#!/usr/bin/env bun
/**
 * Smoke the bundled artifacts: build them, then run each one the way the
 * chassis (or a user) would and check the contracts landed in PR #41 —
 * exactly one stdout JSON line from the daemon entries, a usage line from the
 * CLI on system Bun and again straight off its shebang, which is how the
 * installed `ork` on a user's PATH reaches it. Exits non-zero on failure, so
 * CI can gate on it.
 *
 * The runtime is part of what is smoked: the packaged entries must refuse a
 * runtime that is not Bun 1.4.2 or newer, before they load a store, and the
 * shim must say so itself when there is no Bun to exec at all.
 *
 * Run from anywhere: bun run smoke:resources
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import { chmodSync, closeSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const resources = join(root, 'app/src-tauri/resources');

/**
 * The Bun everything below is spawned on. `process.execPath` is only allowed
 * to stand for it because of the guard: this script refuses to run on anything
 * that is not Bun, so the interpreter running it is Bun by proof rather than
 * by assumption. Under Node the same expression would silently smoke the
 * artifacts on the one runtime they are no longer supported on.
 */
if (!process.versions.bun) {
  console.error('smoke-resources runs on Bun 1.4.2 or newer: bun scripts/smoke-resources.mjs');
  process.exit(1);
}
const BUN = process.execPath;

/**
 * Runs a packaged entry with Bun taken out of `process.versions` first, and a
 * marker printed if `@ork/core`'s store entry ever loads. The same harness the
 * package suites use; here it is pointed at the *bundles*, where the module
 * graph is one file and the ordering is esbuild's to preserve.
 */
const WRONG_RUNTIME = join(root, 'packages/core/test/fixtures/wrong-runtime.ts');

execFileSync(BUN, [join(root, 'scripts/bundle-resources.mjs')], {
  cwd: root,
  stdio: 'inherit',
});

/**
 * The Git verb for a test-double `git`, past the `-c` pairs in front of it.
 *
 * The supervised runner prepends `-c maintenance.autoDetach=false -c
 * gc.autoDetach=false` to every Git child (survivor ruling `01M433BGE8` §2),
 * so `$1` is no longer the verb. A double that branched on `$1` would skip its
 * blocking branch and run the real Git instead. Leaves the verb in `$verb`;
 * the arguments themselves are untouched.
 */
const GIT_VERB_SH = [
  'verb=""; skip=0',
  'for a in "$@"; do',
  '  if [ "$skip" = 1 ]; then skip=0; continue; fi',
  '  if [ "$a" = "-c" ]; then skip=1; continue; fi',
  '  verb="$a"; break',
  'done',
];

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok' : 'FAIL'} - ${name}${ok ? '' : `: ${detail}`}`);
  if (!ok) failures += 1;
};

/** Run a bundle on system Bun, capturing what the chassis would parse. */
const run = (script, ...args) =>
  spawnSync(BUN, [join(resources, script), ...args], { encoding: 'utf8' });

/**
 * Create the graph in `repo`, the way the chassis does it: the packaged CLI,
 * through the service for `home`, which the CLI elects if none is running.
 *
 * There is no one-shot initializer any more. "Init, format migration,
 * configuration changes, sync, and session close-out all enter the service
 * coordinator. No production init helper or repair command independently opens
 * a store" (specification `01M21RJYQP`, decision 1) — so a graph is created
 * under the repository lock, by a process that holds the home lock, with its
 * Git children fenced, exactly like every other write.
 */
const initRepo = (repo, home) => {
  const env = { ...process.env, ORK_HOME: home ?? process.env.ORK_HOME, ORK_BUN: BUN };
  const res = spawnSync(
    BUN,
    [join(resources, 'cli/ork.mjs'), '--repo', repo, 'init', '--json'],
    { encoding: 'utf8', env },
  );
  // And stop the service that init elected. It holds the repository lock for
  // thirty seconds after its last pin, and a scenario that opens the same
  // repository from another home inside that window is refused
  // ORK_REPO_OWNED_ELSEWHERE — correctly, and for a reason that has nothing to
  // do with what it was testing.
  spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
    encoding: 'utf8',
    env,
  });
  return res;
};

/** The one JSON line a daemon prints once it is listening — or null. */
function firstLine(child, ms = 15_000) {
  return new Promise((resolve) => {
    let out = '';
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), ms);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString();
      const at = out.indexOf('\n');
      if (at === -1) return;
      try {
        done(JSON.parse(out.slice(0, at)));
      } catch {
        done(null);
      }
    });
    child.on('exit', () => done(null));
  });
}

// tmpdir(), not the repo: short paths (unix-socket sun_path budget) and no
// chance of an ork entry ever seeing a real repository.
const scratch = mkdtempSync(join(tmpdir(), 'ork-smoke-'));
// Every spawn below inherits this environment, so no scenario — however it
// is written — can elect a service in the user's real Ork home or announce
// itself to the user's real atc. A scenario that needs its own home overrides
// these on its own spawn; one that forgets still lands in scratch. This is
// the same guard scripts/test-home.mjs gives the test suites, for the same
// reason: since the CLI stopped opening stores directly, any command it runs
// is an election.
process.env.ORK_HOME = join(scratch, 'default-home');
process.env.ORK_ATC_EVENTS_SOCKET = join(scratch, 'default-no-atc.sock');
try {
  // 1. The daemon refuses to serve a home it was handed no lock on: one JSON
  //    line naming ORK_NO_HOME_LOCK on stdout, exit 1. There is one shape of
  //    daemon, and a process that has won nothing cannot serve a graph.
  {
    const res = run('daemon/main.mjs', '--repo', scratch, '--no-ui');
    const lines = res.stdout.split('\n').filter(Boolean);
    const line = lines.length === 1 ? JSON.parse(lines[0]) : {};
    check(
      'daemon main.mjs refuses to serve a home it holds no lock on',
      res.status === 1 && lines.length === 1 && line.error?.code === 'ORK_NO_HOME_LOCK',
      `exit ${res.status}, stdout ${JSON.stringify(res.stdout)}`,
    );
  }

  // 2. Init on a fresh repo, through the packaged CLI and the service it
  //    elects — the path the chassis's "create the graph" offer now takes.
  {
    const repo = join(realpathSync(scratch), 'repo');
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    const res = initRepo(repo, join(scratch, 'init-home'));
    let report = {};
    try {
      report = JSON.parse(res.stdout);
    } catch {
      /* reported by the check below */
    }
    check(
      'the packaged CLI initializes a fresh repo through the service',
      res.status === 0 && report.branch === 'orchestrator' && report.repoRoot === repo,
      `exit ${res.status}, stdout ${JSON.stringify((res.stdout ?? '').slice(0, 300))}, stderr ${JSON.stringify((res.stderr ?? '').slice(0, 300))}`,
    );
  }

  // 3. CLI help: a usage line, exit 0.
  {
    const res = run('cli/ork.mjs', '--help');
    check(
      'ork.mjs prints usage',
      res.status === 0 && /^Usage:/m.test(res.stdout),
      `exit ${res.status}, stdout ${JSON.stringify(res.stdout.slice(0, 200))}`,
    );
  }

  // 4. The same CLI executed as a file, which is what the "Install 'ork'
  //    command" menu item leaves on PATH: a symlink to this artifact, run by
  //    the kernel off its shebang. `node ork.mjs` above proves the bundle
  //    runs; only this proves the shebang survived bundling above the
  //    createRequire banner. The x-bit is set here for the same reason the
  //    install sets it — the bundler does not.
  {
    const cli = join(resources, 'cli/ork.mjs');
    chmodSync(cli, statSync(cli).mode | 0o111);
    const res = spawnSync(cli, ['--help'], { encoding: 'utf8' });
    check(
      'ork.mjs runs in place through its shebang',
      res.status === 0 && /^Usage:/m.test(res.stdout),
      `exit ${res.status}, ${res.error?.message ?? ''} stdout ${JSON.stringify(
        (res.stdout ?? '').slice(0, 200),
      )}`,
    );
  }
  // 5. The vendored diagram-design skill from the bundled CLI. Outside a repo
  //    write-skill falls back to the seed taxonomy, which declares `diagram`,
  //    so this passes only when the vendor files shipped beside the bundle —
  //    the exact thing esbuild cannot carry and bundle-resources must copy.
  {
    // cwd is the scratch non-repo on purpose: the fallback taxonomy, and no
    // chance of this smoke spawning a daemon against the real repository.
    const res = spawnSync(
      BUN,
      [join(resources, 'cli/ork.mjs'), 'write-skill', '--print', 'diagram-design'],
      { encoding: 'utf8', cwd: scratch },
    );
    check(
      'ork.mjs finds its vendored diagram-design skill',
      res.status === 0 && res.stdout.includes('name: diagram-design'),
      `exit ${res.status}, stderr ${JSON.stringify((res.stderr ?? '').slice(0, 300))}`,
    );
  }
  // 6. One build ID across every artifact. `bundle-resources` mints one
  //    manifest and injects it into all three bundles through esbuild define,
  //    and the whole handshake rests on that: artifacts of one build work
  //    together and artifacts of two do not, so a bundle that shipped no
  //    manifest could not open a session at all. Checked on the daemon and
  //    init bundles by inspection (neither prints its build without binding a
  //    socket) and on the CLI by running it.
  {
    const manifest = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8'));
    check(
      'the bundle carries a manifest with a fresh id, a revision and a digest',
      typeof manifest.id === 'string' &&
        manifest.id !== '' &&
        manifest.id !== 'dev' &&
        manifest.id !== 'unknown' &&
        /^[0-9a-f]{64}$/.test(manifest.digest ?? '') &&
        typeof manifest.revision === 'string' &&
        manifest.revision !== '',
      `manifest ${JSON.stringify(manifest).slice(0, 300)}`,
    );
    for (const artifact of ['daemon/main.mjs', 'cli/ork.mjs']) {
      check(
        `${artifact} carries the injected manifest`,
        readFileSync(join(resources, artifact), 'utf8').includes(manifest.id),
        `no ${manifest.id} literal in the bundle — esbuild define did not land`,
      );
    }
    // cwd is the scratch non-repo: `ork version` must work with no daemon and
    // no store, which is the situation it exists for.
    const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'version', '--json'], {
      encoding: 'utf8',
      cwd: scratch,
    });
    let report = {};
    try {
      report = JSON.parse(res.stdout);
    } catch {
      /* reported by the check below */
    }
    check(
      'ork.mjs reports the bundle\'s build and no daemon outside a repo',
      res.status === 0 && report.cli?.build === manifest.id,
      `exit ${res.status}, stdout ${JSON.stringify((res.stdout ?? '').slice(0, 300))}`,
    );
    // The environment cannot forge an identity. This is the artifact-level
    // half of the rule the package suites hold at the module level: the old
    // stamp was `process.env.ORK_BUILD || 'dev'`, so anyone could.
    const forged = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'version', '--json'], {
      encoding: 'utf8',
      cwd: scratch,
      env: { ...process.env, ORK_BUILD: 'forged-by-the-environment' },
    });
    let forgedReport = {};
    try {
      forgedReport = JSON.parse(forged.stdout);
    } catch {
      /* reported by the check below */
    }
    check(
      'an ORK_BUILD in the environment cannot substitute for the manifest',
      forgedReport.cli?.build === manifest.id,
      `reported ${JSON.stringify(forgedReport.cli?.build)}, manifest ${manifest.id}`,
    );
  }
  // 7. The mismatch verdict, between two real artifacts of two real builds.
  //    The daemon is the bundle, carrying its injected manifest; the client is
  //    the checkout's own dist CLI, whose manifest is the file at the repo
  //    root — so rewriting that file for the length of this scenario makes it
  //    genuinely a different build, with nothing stubbed on either side.
  {
    const repo = join(scratch, 'mismatch-repo');
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    initRepo(repo, join(scratch, 'mismatch-init-home'));

    // Elected, not per-repository: the CLI opens a session and a repository on
    // the service it talks to (`01M21W82GR`), and only the elected owner of an
    // Ork home has that surface. The lock descriptor is held here and passed in
    // slot 3, exactly as the native host passes the one it won.
    const mismatchHome = join(scratch, 'mismatch-home');
    mkdirSync(mismatchHome, { recursive: true, mode: 0o700 });
    const mismatchLock = openSync(join(mismatchHome, 'service.lock'), 'a', 0o600);
    const daemon = spawn(
      BUN,
      [
        join(resources, 'daemon/main.mjs'),
        '--repo',
        repo,
        '--no-ui',
        '--home',
        mismatchHome,
        '--home-lock-fd',
        '3',
      ],
      {
        stdio: ['ignore', 'pipe', 'pipe', mismatchLock],
        env: { ...process.env, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
      },
    );
    const hello = await firstLine(daemon);
    const rootManifest = join(root, 'ork-build.json');
    const saved = readFileSync(rootManifest, 'utf8');
    try {
      check(
        'the packaged daemon comes up on the scratch repo',
        hello?.ork === 'daemon' && typeof hello.socket === 'string',
        `stdout ${JSON.stringify(hello)}`,
      );
      const devCli = join(root, 'packages/cli/dist/main.js');
      const asOtherBuild = { ...JSON.parse(saved), id: '11111111-2222-4333-8444-555555555555' };
      writeFileSync(rootManifest, JSON.stringify(asOtherBuild, null, 2));
      const res = spawnSync(BUN, [devCli, 'ls', '--json'], {
        encoding: 'utf8',
        cwd: repo,
        env: {
          ...process.env,
          ORK_HOME: mismatchHome,
          ORK_SOCKET: hello?.socket ?? '',
          ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
        },
      });
      let error = {};
      try {
        error = JSON.parse(res.stdout).error ?? {};
      } catch {
        /* reported by the check below */
      }
      check(
        'a client of another build is refused with ORK_BUILD_MISMATCH in --json',
        res.status === 1 &&
          error.code === 'ORK_BUILD_MISMATCH' &&
          error.daemon?.build &&
          error.cli?.build === asOtherBuild.id &&
          Array.isArray(error.recovery) &&
          error.recovery.length === 3,
        `exit ${res.status}, stdout ${JSON.stringify((res.stdout ?? '').slice(0, 400))}`,
      );
      const human = spawnSync(BUN, [devCli, 'ls'], {
        encoding: 'utf8',
        cwd: repo,
        env: {
          ...process.env,
          ORK_HOME: mismatchHome,
          ORK_SOCKET: hello?.socket ?? '',
          ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
        },
      });
      check(
        'and in prose, naming both builds, the installation and stop/drain/start',
        human.status === 1 &&
          human.stderr.includes(asOtherBuild.id) &&
          human.stderr.includes('daemon/main.mjs') &&
          human.stderr.includes('ork daemon stop') &&
          human.stderr.includes('draining') &&
          human.stderr.includes('ork daemon start'),
        `exit ${human.status}, stderr ${JSON.stringify((human.stderr ?? '').slice(0, 400))}`,
      );
      // Restored first: the matching client must work over the same socket,
      // or the refusal above proved nothing but that something was broken.
      writeFileSync(rootManifest, saved);
      const ok = spawnSync(BUN, [devCli, 'ls', '--json'], {
        encoding: 'utf8',
        cwd: repo,
        env: {
          ...process.env,
          ORK_HOME: mismatchHome,
          ORK_SOCKET: hello?.socket ?? '',
          ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
        },
      });
      check(
        'a client of the daemon\'s own build is served over the same socket',
        ok.status === 0,
        `exit ${ok.status}, stdout ${JSON.stringify((ok.stdout ?? '').slice(0, 300))}`,
      );
    } finally {
      writeFileSync(rootManifest, saved);
      daemon.kill('SIGTERM');
      closeSync(mismatchLock);
    }
  }

  // 8. The shim, run the way a user's PATH runs it: through a populated ork
  //    home. This is the whole install layout end to end — the shim resolves
  //    `current`, `current` names a version directory, and the CLI inside it
  //    is the one that answers. The shim text is lifted out of home.rs rather
  //    than written here, so the shim this smokes and the shim the chassis
  //    writes cannot drift apart.
  {
    const homeRs = readFileSync(join(root, 'app/src-tauri/src/home.rs'), 'utf8');
    const shim = homeRs.match(/pub const SHIM: &str = r#"([\s\S]*?)"#;/)?.[1] ?? null;
    if (shim === null) {
      check('home.rs still declares the shim as a raw string', false, 'SHIM const not found');
    } else {
      const home = join(scratch, 'home');
      const stamp = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8')).id;
      // The same name the chassis derives: the version directory is named by
      // the build ID (app/src-tauri/src/home.rs, safe_build).
      const version = join(home, 'versions', stamp.replace(/[^A-Za-z0-9.@_-]/g, '-'));
      mkdirSync(join(home, 'bin'), { recursive: true });
      cpSync(resources, version, { recursive: true });
      symlinkSync(join('versions', stamp.replace(/[^A-Za-z0-9.@_-]/g, '-')), join(home, 'current'));
      const installed = join(home, 'bin', 'ork');
      writeFileSync(installed, shim);
      chmodSync(installed, 0o755);
      // ORK_BUN left unset on purpose: the shim's first move is to look for
      // `bun` on PATH, and that is the prerequisite the whole layout rests on.
      const onPath = `${dirname(BUN)}:${process.env.PATH ?? ''}`;
      const res = spawnSync(installed, ['--help'], {
        encoding: 'utf8',
        cwd: scratch,
        env: { ...process.env, ORK_HOME: home, ORK_BUN: '', PATH: onPath },
      });
      check(
        'the shim runs ork through a populated home',
        res.status === 0 && /^Usage:/m.test(res.stdout ?? ''),
        `exit ${res.status}, ${res.error?.message ?? ''} stdout ${JSON.stringify(
          (res.stdout ?? '').slice(0, 200),
        )} stderr ${JSON.stringify((res.stderr ?? '').slice(0, 200))}`,
      );
      const version_res = spawnSync(installed, ['version', '--json'], {
        encoding: 'utf8',
        cwd: scratch,
        env: { ...process.env, ORK_HOME: home, ORK_BUN: '', PATH: onPath },
      });
      let report = {};
      try {
        report = JSON.parse(version_res.stdout);
      } catch {
        /* reported by the check below */
      }
      check(
        'the shim reports the installed build as the home build',
        report.home?.build === stamp,
        `home build ${JSON.stringify(report.home?.build)} is not the bundle's ${JSON.stringify(stamp)}`,
      );
      check(
        'the shim reports the Bun it ran on, not the Node version Bun emulates',
        typeof report.bun?.version === 'string' &&
          report.bun.version !== process.versions.node &&
          /^\d+\.\d+\.\d+/.test(report.bun.version),
        `bun row ${JSON.stringify(report.bun)}`,
      );

      // 9. The shim with no Bun to find: ORK_BUN naming nothing and a PATH
      //    with no bun on it. The guidance has to come from the shim itself —
      //    a machine without Bun never reaches the preflight inside ork.mjs,
      //    so the alternative is `exec: not found` and a silent 127.
      {
        const res = spawnSync(installed, ['--help'], {
          encoding: 'utf8',
          cwd: scratch,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_BUN: join(scratch, 'no-such-bun'),
            PATH: '/nonexistent',
          },
        });
        const said = `${res.stdout ?? ''}${res.stderr ?? ''}`;
        check(
          'the shim refuses to exec without a Bun, naming the version and where to get it',
          res.status !== 0 && said.includes('1.4.2') && said.includes('bun.sh') &&
            said.includes('ORK_BUN'),
          `exit ${res.status}, said ${JSON.stringify(said.slice(0, 300))}`,
        );
      }

      // 10. A leftover ORK_NODE from the Node era. Nothing reads it any more,
      //     so the shim says so and carries on rather than leaving somebody
      //     with a deliberate-looking override that does nothing.
      {
        const res = spawnSync(installed, ['--help'], {
          encoding: 'utf8',
          cwd: scratch,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_BUN: '',
            ORK_NODE: '/usr/local/bin/node',
            PATH: onPath,
          },
        });
        check(
          'a stale ORK_NODE is ignored with a diagnostic naming ORK_BUN',
          res.status === 0 &&
            (res.stderr ?? '').includes('ORK_NODE') &&
            (res.stderr ?? '').includes('ORK_BUN') &&
            /^Usage:/m.test(res.stdout ?? ''),
          `exit ${res.status}, stderr ${JSON.stringify((res.stderr ?? '').slice(0, 300))}`,
        );
      }
    }
  }

  // 11. The packaged entries on a runtime that is not Bun. The bundles are one
  //     file each, so this is the only place the ordering can be checked where
  //     it actually ships: the guidance must be printed, and the store inside
  //     the bundle must never have run — proven by the absence of the
  //     ORK_NO_REPO line the daemon and init produce the moment they reach it.
  for (const [name, entry, shape] of [['daemon/main.mjs', 'daemon/main.mjs', 'daemon']]) {
    const res = spawnSync(
      BUN,
      [WRONG_RUNTIME, join(resources, entry), 'none', '--repo', scratch, '--no-ui'],
      { encoding: 'utf8', cwd: scratch },
    );
    const lines = (res.stdout ?? '').split('\n').filter(Boolean);
    let line = {};
    try {
      line = JSON.parse(lines[0] ?? '{}');
    } catch {
      /* reported by the check below */
    }
    check(
      `${name} refuses a runtime that is not Bun 1.4.2+, before any store loads`,
      res.status === 1 &&
        line.ork === shape &&
        line.error?.code === 'ORK_NO_BUN' &&
        line.error?.message?.includes('1.4.2') &&
        !(res.stdout ?? '').includes('CORE_LOADED') &&
        !(res.stdout ?? '').includes('ORK_NO_REPO'),
      `exit ${res.status}, stdout ${JSON.stringify((res.stdout ?? '').slice(0, 400))}`,
    );
  }
  {
    const res = spawnSync(BUN, [WRONG_RUNTIME, join(resources, 'cli/ork.mjs'), '1.4.1', '--help'], {
      encoding: 'utf8',
      cwd: scratch,
    });
    check(
      'cli/ork.mjs refuses a Bun older than 1.4.2, before any store loads',
      res.status === 1 &&
        (res.stderr ?? '').includes('1.4.2') &&
        (res.stderr ?? '').includes('1.4.1') &&
        !(res.stdout ?? '').includes('CORE_LOADED') &&
        !/^Usage:/m.test(res.stdout ?? ''),
      `exit ${res.status}, stderr ${JSON.stringify((res.stderr ?? '').slice(0, 300))}`,
    );
  }

  // 14. The native service host, packaged. Election is the one thing in this
  //     build that only exists between processes: one Ork home, one owner,
  //     decided by a kernel advisory lock rather than by a socket file
  //     (specification `01M21RJYQP`, decision 2). Everything below runs the
  //     *bundled* host against the *bundled* daemon, in isolated ork homes
  //     under this scratch directory — never the user's ~/.ork.
  {
    const HOST = join(resources, 'host/ork-service-host');
    /**
     * The user's own login-service directory, listed and never written. The
     * specification's rule is that the service is an ordinary child inside the
     * login session with nothing registered to restart it, and the way to keep
     * that true is to notice the moment something appears here.
     */
    const loginServicesNow = () => {
      try {
        return readdirSync(join(homedir(), 'Library', 'LaunchAgents')).sort();
      } catch {
        return [];
      }
    };
    const loginServicesBefore = loginServicesNow();
    // Read here rather than borrowed from scenario 6's block scope: this
    // section stands on its own, and the manifest is the artifact set's own.
    const build = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8'));
    check(
      'the bundle carries the native service host, executable',
      statSync(HOST).isFile() && (statSync(HOST).mode & 0o111) !== 0,
      `mode ${statSync(HOST).mode.toString(8)}`,
    );

    // realpath: the daemon reports the repository it opened by real path, and
    // macOS's tmpdir is a symlink, so an unresolved path fails the comparison.
    const svcRepo = join(realpathSync(scratch), 'svc-repo');
    execFileSync('git', ['init', '--quiet', svcRepo]);
    execFileSync('git', ['-C', svcRepo, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', svcRepo, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', svcRepo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    initRepo(svcRepo, join(scratch, 'svc-init-home'));

    /** Run the packaged host against `home`, and read its one JSON line. */
    const host = (home, ...args) => {
      const res = spawnSync(HOST, args, {
        encoding: 'utf8',
        env: {
          ...process.env,
          ORK_HOME: home,
          ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
        },
      });
      let line = null;
      try {
        line = JSON.parse((res.stdout ?? '').split('\n')[0]);
      } catch {
        /* reported by the caller's check */
      }
      return { line, status: res.status, stderr: res.stderr ?? '' };
    };
    const start = (home) => host(home, 'start', '--repo', svcRepo, '--bun', BUN);
    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const stop = (home) => {
      try {
        const doc = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
        process.kill(doc.pid, 'SIGTERM');
      } catch {
        /* nothing owning it */
      }
    };

    // 14a. Concurrent cold starts: exactly one owner, and every loser is told
    //      where it is. Spawned genuinely in parallel, not one after another.
    {
      const home = join(scratch, 'svc-race');
      mkdirSync(home, { recursive: true });
      const racers = await Promise.all(
        [0, 1, 2, 3].map(
          () =>
            new Promise((resolve) => {
              const child = spawn(HOST, ['start', '--repo', svcRepo, '--bun', BUN], {
                stdio: ['ignore', 'pipe', 'pipe'],
                env: {
                  ...process.env,
                  ORK_HOME: home,
                  ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
                },
              });
              let out = '';
              child.stdout.on('data', (c) => (out += c.toString()));
              child.on('close', (status) => {
                let line = null;
                try {
                  line = JSON.parse(out.split('\n')[0]);
                } catch {
                  /* reported below */
                }
                resolve({ line, status });
              });
            }),
        ),
      );
      const elected = racers.filter((r) => r.line?.elected === true);
      const owners = new Set(racers.map((r) => r.line?.pid));
      check(
        'concurrent cold starts elect exactly one owner, and the losers join it',
        elected.length === 1 &&
          owners.size === 1 &&
          racers.every((r) => r.line?.state === 'ready' && r.status === 0),
        `elected ${elected.length}, owners ${[...owners].join()}, ` +
          `states ${racers.map((r) => r.line?.state).join()}`,
      );
      check(
        'the elected owner binds a 0600 socket in an owner-only home',
        (statSync(home).mode & 0o777) === 0o700 &&
          (statSync(join(home, 'daemon.sock')).mode & 0o777) === 0o600 &&
          (statSync(join(home, 'service.json')).mode & 0o777) === 0o600,
        `home ${(statSync(home).mode & 0o777).toString(8)}`,
      );

      // 14b. Status through the host, on the same home, without starting one.
      const status = host(home, 'status');
      check(
        'ork-service-host status reports the running owner without starting one',
        status.status === 0 &&
          status.line?.elected === false &&
          status.line?.state === 'ready' &&
          status.line?.pid === racers[0].line?.pid &&
          status.line?.repo === svcRepo,
        `status ${JSON.stringify(status.line)}`,
      );

      // 14c. The packaged CLI joins that same endpoint — over a socket the
      //      host itself never opened, which is the half only the runtime can
      //      do. And an ORK_SOCKET naming this home's service from *another*
      //      home is refused rather than obeyed.
      const cli = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'status', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, ORK_HOME: home },
      });
      let cliLine = {};
      try {
        cliLine = JSON.parse(cli.stdout);
      } catch {
        /* reported below */
      }
      check(
        'the packaged ork daemon status joins the endpoint and confirms its build',
        cli.status === 0 && cliLine.answering === true && cliLine.serving === build.id,
        `exit ${cli.status}, stdout ${JSON.stringify((cli.stdout ?? '').slice(0, 300))}`,
      );

      const stale = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'ls', '--json'], {
        encoding: 'utf8',
        cwd: svcRepo,
        env: {
          ...process.env,
          ORK_HOME: join(scratch, 'svc-elsewhere'),
          ORK_SOCKET: join(home, 'daemon.sock'),
        },
      });
      let staleError = {};
      try {
        staleError = JSON.parse(stale.stdout).error ?? {};
      } catch {
        /* reported below */
      }
      check(
        'an ORK_SOCKET naming another home\'s service is refused, with how to clear it',
        stale.status === 1 &&
          staleError.code === 'ORK_SOCKET_OVERRIDE_STALE' &&
          (staleError.message ?? '').includes('unset ORK_SOCKET'),
        `exit ${stale.status}, stdout ${JSON.stringify((stale.stdout ?? '').slice(0, 300))}`,
      );

      // 14d. A live owner is never displaced; a stale socket from a killed one
      //      is. The lock, not the file, is what decides.
      const before = statSync(join(home, 'daemon.sock')).ino;
      const joined = start(home);
      check(
        'a second starter joins the live owner rather than taking its socket',
        joined.line?.elected === false &&
          joined.line?.pid === racers[0].line?.pid &&
          statSync(join(home, 'daemon.sock')).ino === before,
        `joined ${JSON.stringify(joined.line)}`,
      );

      const killed = racers[0].line.pid;
      process.kill(killed, 'SIGKILL');
      for (let i = 0; i < 200 && alive(killed); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const succeeded = start(home);
      check(
        'the next owner replaces the socket a SIGKILLed one left behind',
        succeeded.line?.elected === true &&
          succeeded.line?.state === 'ready' &&
          succeeded.line?.pid !== killed &&
          statSync(join(home, 'daemon.sock')).ino !== before,
        `succeeded ${JSON.stringify(succeeded.line)}`,
      );
      stop(home);
    }

    // 14e. The host outlives its starter. A starter spawns it detached and
    //      exits at once; the service comes up anyway, in a session of its own,
    //      with nothing registered with the system to bring it back.
    {
      const home = join(scratch, 'svc-outlive');
      mkdirSync(home, { recursive: true });
      const starter = join(scratch, 'starter.mjs');
      writeFileSync(
        starter,
        [
          "import { spawn } from 'node:child_process';",
          'const [host, repo, bun] = process.argv.slice(2);',
          "const child = spawn(host, ['start', '--repo', repo, '--bun', bun], {",
          "  detached: true, stdio: ['ignore', 'ignore', 'ignore'],",
          '});',
          'child.unref();',
          '',
        ].join('\n'),
      );
      const ran = spawnSync(BUN, [starter, HOST, svcRepo, BUN], {
        encoding: 'utf8',
        env: {
          ...process.env,
          ORK_HOME: home,
          ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
        },
      });
      let doc = null;
      for (let i = 0; i < 400 && doc?.state !== 'ready'; i++) {
        try {
          doc = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
        } catch {
          doc = null;
        }
        if (doc?.state !== 'ready') await new Promise((r) => setTimeout(r, 50));
      }
      check(
        'the service outlives the process that started it',
        ran.status === 0 && doc?.state === 'ready' && alive(doc.pid),
        `starter exit ${ran.status}, service ${JSON.stringify(doc)}`,
      );
      const pgid =
        doc === null
          ? ''
          : spawnSync('ps', ['-o', 'pgid=', '-p', String(doc.pid)], { encoding: 'utf8' }).stdout.trim();
      check(
        'and runs in a process group of its own, not the starter\'s',
        pgid !== '' && pgid !== String(ran.pid) && pgid !== String(process.pid),
        `pgid ${JSON.stringify(pgid)}`,
      );
      // The other half of the same rule: the service belongs to this login
      // session and ends with it, so nothing was registered with the system to
      // bring it back. Read-only — the user's own directory is listed, never
      // written — and compared against the listing taken before any host ran.
      check(
        'and nothing was registered with the system to restart it',
        loginServicesNow().join('\u0000') === loginServicesBefore.join('\u0000'),
        `before ${loginServicesBefore.join()}, after ${loginServicesNow().join()}`,
      );
      stop(home);
    }

    // 14f. A home whose socket path is far past the platform's 104-byte
    //      sun_path field. Bun binds and connects on it (runtime ruling
    //      `01M21P31YA`), so it is served rather than refused — the check this
    //      replaces would have refused it outright.
    {
      const home = join(scratch, 'l'.repeat(70), 'o'.repeat(70), 'ng');
      mkdirSync(home, { recursive: true });
      const socket = join(home, 'daemon.sock');
      const started = start(home);
      const cli = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'status', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, ORK_HOME: home },
      });
      let line = {};
      try {
        line = JSON.parse(cli.stdout);
      } catch {
        /* reported below */
      }
      check(
        'a socket path past 104 bytes binds, and the packaged CLI connects to it',
        Buffer.byteLength(socket) > 104 &&
          started.line?.state === 'ready' &&
          cli.status === 0 &&
          line.answering === true,
        `${Buffer.byteLength(socket)} bytes, host ${JSON.stringify(started.line)}, ` +
          `cli ${JSON.stringify((cli.stdout ?? '').slice(0, 200))}`,
      );
      stop(home);
    }

    // 14g. The lifecycle, on the packaged artifacts: `ork daemon stop` drains
    //      and records the marker, a fresh start carries that marker forward
    //      and mints a new epoch, and `ork daemon status` prints every
    //      control-v1 health field (specification `01M21RJYQP`, decision 2 and
    //      decision 4).
    {
      const home = join(scratch, 'svc-stop');
      mkdirSync(home, { recursive: true });
      const started = start(home);
      const cli = (...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
          encoding: 'utf8',
          env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
        });

      const status = cli('daemon', 'status');
      const fields = [
        'control v1',
        'epoch   ',
        'build   ',
        'install ',
        'format  graph',
        'schema  ',
        'pending ',
        'stop    ',
      ];
      check(
        'ork daemon status prints every control-v1 health field',
        status.status === 0 && fields.every((field) => (status.stdout ?? '').includes(field)),
        `exit ${status.status}: ${JSON.stringify((status.stdout ?? '') + (status.stderr ?? ''))}`,
      );

      const stopped = cli('daemon', 'stop', '--json');
      let report = {};
      try {
        report = JSON.parse(stopped.stdout);
      } catch {
        /* reported below */
      }
      let doc = null;
      try {
        doc = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
      } catch {
        /* reported below */
      }
      check(
        'ork daemon stop drains the service and records the intentional-stop sequence',
        stopped.status === 0 &&
          report.stopped === true &&
          doc?.stop?.sequence === 1 &&
          doc?.stop?.kind === 'graceful' &&
          !alive(started.line?.pid ?? -1),
        `exit ${stopped.status}, report ${JSON.stringify(report)}, doc ${JSON.stringify(doc?.stop)}`,
      );

      // A fresh service is a new epoch, and the marker is history it carries.
      const again = start(home);
      let after = null;
      try {
        after = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
      } catch {
        /* reported below */
      }
      check(
        'a fresh service starts a new epoch and carries the stop marker forward',
        again.line?.state === 'ready' &&
          after?.epoch !== started.line?.epoch &&
          after?.stop?.sequence === 1,
        `first ${started.line?.epoch}, second ${after?.epoch}, marker ${JSON.stringify(after?.stop)}`,
      );

      // 14h. Force-stop, from a CLI of another build. It records the marker
      //      first, verifies the target by PID and kernel start time, and
      //      signals the process group — none of which goes near the RPC
      //      handshake, which is exactly why it works across a mismatch.
      //
      //      The other build is the checkout's own CLI with the root manifest
      //      rewritten for the length of this scenario, the same device
      //      scenario 6 uses: two real artifacts that genuinely disagree,
      //      rather than a flag saying they do.
      const rootBuild = join(root, 'ork-build.json');
      const savedRoot = readFileSync(rootBuild, 'utf8');
      const otherBuild = { ...JSON.parse(savedRoot), id: '99999999-8888-4777-8666-555555555555' };
      let mismatched;
      let forced = {};
      try {
        writeFileSync(rootBuild, JSON.stringify(otherBuild, null, 2));
        // Proof the two really disagree: an ordinary command through this CLI
        // is refused by the running service.
        const refused = spawnSync(BUN, [join(root, 'packages/cli/dist/main.js'), 'ls', '--json'], {
          encoding: 'utf8',
          cwd: svcRepo,
          env: { ...process.env, ORK_HOME: home, ORK_SOCKET: join(home, 'daemon.sock') },
        });
        let refusal = {};
        try {
          refusal = JSON.parse(refused.stdout).error ?? {};
        } catch {
          /* reported below */
        }
        check(
          'an ordinary command from that other build is refused by the running service',
          refused.status === 1 && refusal.code === 'ORK_BUILD_MISMATCH',
          `exit ${refused.status}, stdout ${JSON.stringify((refused.stdout ?? '').slice(0, 300))}`,
        );
        mismatched = spawnSync(
          BUN,
          [join(root, 'packages/cli/dist/main.js'), 'daemon', 'force-stop', '--json'],
          {
            encoding: 'utf8',
            env: {
              ...process.env,
              ORK_HOME: home,
              ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
            },
          },
        );
        try {
          forced = JSON.parse(mismatched.stdout);
        } catch {
          /* reported below */
        }
      } finally {
        writeFileSync(rootBuild, savedRoot);
      }
      let marked = null;
      try {
        marked = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
      } catch {
        /* reported below */
      }
      check(
        'ork daemon force-stop ends the service from a CLI of another build',
        mismatched.status === 0 &&
          forced.stopped === true &&
          marked?.stop?.sequence === 2 &&
          marked?.stop?.kind === 'force' &&
          !alive(again.line?.pid ?? -1),
        `exit ${mismatched.status}, report ${JSON.stringify(forced)}, marker ${JSON.stringify(marked?.stop)}`,
      );

      // And the identity really was checked: the diagnostics record the
      // kernel's own start time for that PID, in the form the host reads back.
      check(
        'the diagnostics carry the kernel start time a force-stop verifies against',
        typeof marked?.startTime === 'string' && /^\d+\.\d{6}$/.test(marked.startTime),
        `startTime ${JSON.stringify(marked?.startTime)}`,
      );
      stop(home);
    }

    // 14j. Local state, on the packaged artifacts: a fresh home builds
    //      `state.sqlite3` and reaches ready with the ledger named in health,
    //      and a home already holding somebody else's file refuses rather than
    //      initializing over it (specification `01M21RJYQP`, decision 6).
    {
      const home = join(scratch, 'svc-local-state');
      mkdirSync(home, { recursive: true });
      const started = start(home);
      const status = spawnSync(
        BUN,
        [join(resources, 'cli/ork.mjs'), 'daemon', 'status', '--json'],
        {
          encoding: 'utf8',
          env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
        },
      );
      let health = {};
      try {
        health = JSON.parse(status.stdout).health ?? JSON.parse(status.stdout);
      } catch {
        /* reported below */
      }
      const dbPath = join(home, 'state.sqlite3');
      const schema = Array.isArray(health.localStateSchema) ? health.localStateSchema : [];
      check(
        'a fresh home builds state.sqlite3 and reaches ready with its ledger in health',
        started.line?.state === 'ready' &&
          statSync(dbPath, { throwIfNoEntry: false })?.size > 0 &&
          schema.length > 0 &&
          schema.every((step) => /^\d{4}_/.test(step)),
        `host ${JSON.stringify(started.line)}, schema ${JSON.stringify(schema)}, ` +
          `db ${statSync(dbPath, { throwIfNoEntry: false })?.size ?? 'missing'}`,
      );
      // The ledger really is in the file, and the ladder's step really built
      // its table: read it with the runtime's own binding, not through ork.
      let inFile = { steps: [], tables: [] };
      try {
        const { Database } = await import('bun:sqlite');
        const db = new Database(dbPath, { readwrite: true, create: false });
        inFile = {
          steps: db.query('select name from ork_schema_ledger order by timestamp').all().map((r) => r.name),
          tables: db
            .query("select name from sqlite_master where type = 'table' order by name")
            .all()
            .map((r) => r.name),
        };
        db.close();
      } catch (err) {
        inFile = { steps: [], tables: [], error: String(err) };
      }
      check(
        'and the published database holds that ledger and the tables its steps build',
        inFile.steps.length > 0 &&
          inFile.steps.join() === schema.join() &&
          inFile.tables.includes('registrations'),
        `file ${JSON.stringify(inFile)}`,
      );
      // A restart opens what is there rather than building again.
      stop(home);
      for (let i = 0; i < 200 && alive(started.line?.pid ?? -1); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const again = start(home);
      check(
        'a second start opens the database it already has',
        again.line?.state === 'ready' && readdirSync(join(home, 'migrations')).length === 1,
        `host ${JSON.stringify(again.line)}, migrations ${JSON.stringify(readdirSync(join(home, 'migrations')))}`,
      );
      stop(home);
    }

    // 14l. Local state at an older ledger, on the packaged artifacts: the
    //      schema-only upgrade runs automatically, behind a backup under
    //      `migrations/`, and the home reaches ready (specification
    //      `01M21RJYQP`, decision 6). The empty ledger is the older ledger the
    //      shipped one-step ladder can express.
    {
      const home = join(scratch, 'svc-upgrade');
      mkdirSync(home, { recursive: true });
      const dbPath = join(home, 'state.sqlite3');
      const { Database } = await import('bun:sqlite');
      {
        // A database an older ork left behind: the migrator's ledger table,
        // with no rows in it, and rows of its own that must survive.
        const old = new Database(dbPath, { create: true });
        old.exec(
          'create table ork_schema_ledger (name varchar(255) not null primary key, timestamp varchar(255) not null)',
        );
        old.exec('create table keepsakes (k text primary key, v text)');
        old.query('insert into keepsakes (k, v) values (?, ?)').run('claim', 'still mine');
        old.close();
      }

      const upgraded = start(home);
      let health = {};
      try {
        const status = spawnSync(
          BUN,
          [join(resources, 'cli/ork.mjs'), 'daemon', 'status', '--json'],
          {
            encoding: 'utf8',
            env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
          },
        );
        health = JSON.parse(status.stdout).health ?? JSON.parse(status.stdout);
      } catch {
        /* reported below */
      }

      let after = { steps: [], tables: [], keepsakes: [] };
      try {
        const db = new Database(dbPath, { readwrite: true, create: false });
        after = {
          steps: db.query('select name from ork_schema_ledger order by timestamp').all().map((r) => r.name),
          tables: db
            .query("select name from sqlite_master where type = 'table' order by name")
            .all()
            .map((r) => r.name),
          keepsakes: db.query('select k, v from keepsakes').all(),
        };
        db.close();
      } catch (err) {
        after = { steps: [], tables: [], keepsakes: [], error: String(err) };
      }

      const schema = Array.isArray(health.localStateSchema) ? health.localStateSchema : [];
      check(
        'a home at an older ledger upgrades itself to ready, applying the missing steps',
        upgraded.line?.state === 'ready' &&
          schema.length > 0 &&
          after.steps.join() === schema.join() &&
          after.tables.includes('registrations') &&
          // The upgrade "converts no graph, clears no claim or tether": the
          // rows that were there are still there, unchanged.
          after.keepsakes.length === 1 &&
          after.keepsakes[0]?.v === 'still mine',
        `host ${JSON.stringify(upgraded.line)}, schema ${JSON.stringify(schema)}, ` +
          `file ${JSON.stringify(after)}`,
      );

      // The backup: one upgrade record under `migrations/`, complete, naming a
      // file that is there and hashes to what it recorded.
      let record = null;
      let backup = { exists: false, hash: null };
      try {
        const dirs = readdirSync(join(home, 'migrations'));
        for (const dir of dirs) {
          const doc = JSON.parse(readFileSync(join(home, 'migrations', dir, 'local-state.json'), 'utf8'));
          if (doc.kind === 'upgrade') record = { ...doc, dir };
        }
        if (record?.backup) {
          const path = join(home, 'migrations', record.dir, record.backup.file);
          const { createHash } = await import('node:crypto');
          backup = {
            exists: true,
            hash: createHash('sha256').update(readFileSync(path)).digest('hex'),
          };
        }
      } catch {
        /* reported below */
      }
      check(
        'and it backed the database up under migrations/ before the first step, hash and all',
        record !== null &&
          record.kind === 'upgrade' &&
          record.source.length === 0 &&
          record.target.join() === schema.join() &&
          record.completedAt !== null &&
          record.error === null &&
          backup.exists &&
          backup.hash === record.backup.hash,
        `record ${JSON.stringify(record)}, backup ${JSON.stringify(backup)}`,
      );

      // A restart opens what is now current rather than upgrading it again.
      stop(home);
      for (let i = 0; i < 200 && alive(upgraded.line?.pid ?? -1); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const again = start(home);
      let upgrades = [];
      try {
        upgrades = readdirSync(join(home, 'migrations')).filter((dir) => {
          const doc = JSON.parse(readFileSync(join(home, 'migrations', dir, 'local-state.json'), 'utf8'));
          return doc.kind === 'upgrade';
        });
      } catch {
        /* reported below */
      }
      check(
        'a second start finds the ledger current and upgrades nothing again',
        again.line?.state === 'ready' && upgrades.length === 1,
        `host ${JSON.stringify(again.line)}, upgrades ${JSON.stringify(upgrades)}`,
      );
      stop(home);
    }

    // 14k. A home holding a database that is not ork's: refused, named, and
    //      left exactly as it was found.
    {
      const home = join(scratch, 'svc-foreign-state');
      mkdirSync(home, { recursive: true });
      const foreign = join(home, 'state.sqlite3');
      writeFileSync(foreign, 'this file belongs to somebody else\n');
      const before = readFileSync(foreign);
      const refused = host(home, 'start', '--repo', svcRepo, '--bun', BUN, '--wait-ms', '6000');
      let doc = null;
      try {
        doc = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
      } catch {
        /* reported below */
      }
      check(
        'a foreign state.sqlite3 refuses with ORK_LOCAL_STATE_UNAVAILABLE and is never written over',
        refused.line?.state !== 'ready' &&
          doc?.stop?.kind === 'startup-failure' &&
          String(doc?.stop?.reason ?? '').includes('ORK_LOCAL_STATE_UNAVAILABLE') &&
          readFileSync(foreign).equals(before),
        `host ${JSON.stringify(refused.line)}, marker ${JSON.stringify(doc?.stop)}`,
      );
    }

    // 14m. The arrangement, through a real packaged daemon restart
    //      (`01M21W86W9`). Two repositories, an open list with a selection,
    //      the window preferences, one repository's tabs and the other's graph
    //      presentation — written through the service's own RPC, then the
    //      service is stopped and started again and asked what it remembers.
    //
    //      Only a restart can tell durable state from a map somebody left in
    //      memory, which is why this is here and not in a unit test. The last
    //      check is the other half of the promise: none of it produced a
    //      commit on the data branch.
    {
      const home = join(scratch, 'svc-arrangement');
      mkdirSync(home, { recursive: true });
      const build = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8')).id;
      /** One RPC over the packaged service's private socket, as its own build. */
      const rpc = (body) =>
        new Promise((resolve) => {
          const payload = JSON.stringify(body);
          const req = http.request(
            {
              socketPath: join(home, 'daemon.sock'),
              path: '/rpc',
              method: 'POST',
              timeout: 20_000,
              // A fresh connection every time. The socket file is replaced by
              // the restart below, and a pooled connection to the service that
              // is gone would answer for the one that is here.
              agent: false,
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
                'x-ork-build': build,
              },
            },
            (res) => {
              const chunks = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => {
                try {
                  resolve(JSON.parse(Buffer.concat(chunks).toString()));
                } catch (err) {
                  resolve({ ok: false, error: { code: 'ORK_SMOKE', message: String(err) } });
                }
              });
            },
          );
          req.on('error', (err) => resolve({ ok: false, error: { code: 'ORK_SMOKE', message: String(err) } }));
          req.on('timeout', () => req.destroy(new Error('rpc timeout')));
          req.end(payload);
        });
      const result = (answer) => (answer?.ok === true ? answer.result : null);

      const repoA = join(realpathSync(scratch), 'arr-a');
      const repoB = join(realpathSync(scratch), 'arr-b');
      for (const repo of [repoA, repoB]) {
        execFileSync('git', ['init', '--quiet', repo]);
        execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
        execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
        execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'init', '--json'], {
          encoding: 'utf8',
          cwd: repo,
          env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
        });
      }
      const commitsOn = (repo) =>
        execFileSync('git', ['-C', repo, 'rev-list', '--all', '--count'], { encoding: 'utf8' }).trim();
      const beforeA = commitsOn(repoA);
      const beforeB = commitsOn(repoB);

      const tabs = {
        v: 2,
        tabs: [
          {
            id: 'left',
            focus: 'ROOT',
            sel: null,
            mode: null,
            viewport: { x: 24, y: -8, zoom: 1.25 },
            filter: { statuses: [], types: [], needsMe: false, frontier: false, touchedWithin: null, text: '', neighbourhood: null },
          },
          {
            id: 'right',
            focus: 'ROOT',
            sel: 'ROOT',
            mode: 'subtree',
            viewport: null,
            filter: { statuses: ['todo'], types: [], needsMe: true, frontier: false, touchedWithin: 7, text: 'arr', neighbourhood: { anchor: 'ROOT', hops: 2 } },
          },
        ],
        activeId: 'right',
        mru: ['left'],
      };

      const started = start(home);
      const session = result(await rpc({ op: 'session.open', args: [] }))?.session;
      const openedA = result(await rpc({ op: 'repo.open', args: [{ checkout: repoA }], session }));
      const openedB = result(await rpc({ op: 'repo.open', args: [{ checkout: repoB }], session }));
      const regA = openedA?.registration?.id;
      const regB = openedB?.registration?.id;

      // A handle on a global operation is rejected rather than read as a
      // current selection (specification `01M21RJYQP`, decision 4).
      const rejected = await rpc({ op: 'state.read', args: [], session, handle: openedA?.handle });
      check(
        'the packaged service rejects a repository handle on a global arrangement op',
        rejected?.ok === false && rejected.error?.code === 'ORK_HANDLE_INVALID',
        `answer ${JSON.stringify(rejected)}`,
      );

      const patched = await rpc({
        op: 'state.patch',
        args: [
          {
            open: [
              { kind: 'registration', id: regA },
              { kind: 'registration', id: regB },
            ],
            selected: { kind: 'registration', id: regB },
            preferences: { terminalWidth: 815, panelWidth: 505, railMode: 'collapsed', activityOpen: true },
          },
        ],
        session,
      });
      const wroteTabs = await rpc({ op: 'view.write', args: [{ tabs }], session, handle: openedA?.handle });
      const wrotePresentation = await rpc({
        op: 'view.write',
        args: [{ presentation: { viewMode: 'tree', direction: 'DOWN', reveal: ['doc'], showArchived: true } }],
        session,
        handle: openedB?.handle,
      });
      check(
        'a packaged service stores an open list, a selection, preferences, tabs and presentation',
        started.line?.state === 'ready' &&
          patched?.ok === true &&
          wroteTabs?.ok === true &&
          wrotePresentation?.ok === true,
        `host ${JSON.stringify(started.line)}, patch ${JSON.stringify(patched)}, tabs ${JSON.stringify(wroteTabs?.error)}`,
      );

      // The restart. Nothing this service held in memory survives it.
      spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
      });
      const restarted = start(home);
      const session2 = result(await rpc({ op: 'session.open', args: [] }))?.session;
      const state = result(await rpc({ op: 'state.read', args: [], session: session2 }));
      const reopenedA = result(await rpc({ op: 'repo.open', args: [{ checkout: repoA }], session: session2 }));
      const reopenedB = result(await rpc({ op: 'repo.open', args: [{ checkout: repoB }], session: session2 }));
      const viewA = result(await rpc({ op: 'view.read', args: [], session: session2, handle: reopenedA?.handle }));
      const viewB = result(await rpc({ op: 'view.read', args: [], session: session2, handle: reopenedB?.handle }));

      check(
        'the open list, the selection and the preferences come back after the restart',
        restarted.line?.state === 'ready' &&
          restarted.line?.epoch !== started.line?.epoch &&
          JSON.stringify(state?.open?.map((e) => e.id)) === JSON.stringify([regA, regB]) &&
          JSON.stringify(state?.open?.map((e) => e.checkout)) === JSON.stringify([repoA, repoB]) &&
          state?.selected?.id === regB &&
          JSON.stringify(state?.preferences) ===
            JSON.stringify({ terminalWidth: 815, panelWidth: 505, railMode: 'collapsed', activityOpen: true }),
        `epochs ${started.line?.epoch} → ${restarted.line?.epoch}, state ${JSON.stringify(state)}`,
      );

      check(
        'the tabs and the graph presentation come back with them, and stay apart',
        JSON.stringify(viewA?.tabs) === JSON.stringify(tabs) &&
          viewA?.refusal === null &&
          JSON.stringify(viewB?.presentation) ===
            JSON.stringify({ viewMode: 'tree', direction: 'DOWN', reveal: ['doc'], showArchived: true }) &&
          viewB?.tabs === null,
        `A ${JSON.stringify(viewA)}, B ${JSON.stringify(viewB)}`,
      );

      check(
        'and none of it wrote a commit on either data branch',
        commitsOn(repoA) === beforeA && commitsOn(repoB) === beforeB,
        `A ${beforeA} → ${commitsOn(repoA)}, B ${beforeB} → ${commitsOn(repoB)}`,
      );
      stop(home);
    }

    // 14o. A crash in the middle of an arrangement write (`01M21W87VB`).
    //
    //      "A crash may lose unsaved text; durable draft recovery is excluded"
    //      (specification `01M21RJYQP`, decision 7) — which is a promise about
    //      the *other* half too: what was acknowledged is on disk, and nothing
    //      is left half-written. The transaction and `synchronous FULL` are
    //      what make that true (decision 6), and this is the check that they
    //      do, rather than the assumption that they do.
    //
    //      One value is stored and acknowledged, a burst of a second value is
    //      sent, and the process holding the database is SIGKILLed in the
    //      middle of it — the writer, so this is the strongest version of the
    //      crash: no drain, no close, no checkpoint. Then the file is opened
    //      cold and the service is started again, and both have to find one of
    //      exactly two documents.
    {
      const home = join(scratch, 'svc-crash');
      mkdirSync(home, { recursive: true });
      const build = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8')).id;
      /**
       * One RPC that always settles, even when the server is SIGKILLed under it.
       *
       * The scenario's whole point is requests in flight when the process
       * holding the socket dies, and a request whose answer is *never* coming
       * is the ordinary case here rather than a fault. A connection torn down
       * mid-response does not reliably raise `error` on this runtime, so the
       * settle is guarded and there is a deadline behind it: an unanswered
       * write is reported as unanswered, never awaited forever.
       */
      const rpc = (body) =>
        new Promise((resolve) => {
          const payload = JSON.stringify(body);
          let settled = false;
          let timer = null;
          const settle = (answer) => {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            resolve(answer);
          };
          const req = http.request(
            {
              socketPath: join(home, 'daemon.sock'),
              path: '/rpc',
              method: 'POST',
              agent: false,
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
                'x-ork-build': build,
              },
            },
            (res) => {
              const chunks = [];
              res.on('data', (c) => chunks.push(c));
              res.on('end', () => {
                try {
                  settle(JSON.parse(Buffer.concat(chunks).toString()));
                } catch (err) {
                  settle({ ok: false, error: { code: 'ORK_SMOKE', message: String(err) } });
                }
              });
            },
          );
          req.on('error', (err) =>
            settle({ ok: false, error: { code: 'ORK_SMOKE', message: String(err) } }),
          );
          // The socket going away without a response is the crash, not an
          // error. Deferred by a turn so a response that did arrive settles
          // first: `close` follows a completed response as well as a torn one.
          req.on('close', () =>
            setTimeout(() => settle({ ok: false, error: { code: 'ORK_SMOKE_CLOSED' } }), 0),
          );
          timer = setTimeout(() => {
            req.destroy();
            settle({ ok: false, error: { code: 'ORK_SMOKE_TIMEOUT' } });
          }, 20_000);
          req.end(payload);
        });
      const result = (answer) => (answer?.ok === true ? answer.result : null);

      const repo = join(realpathSync(scratch), 'crash-repo');
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'init', '--json'], {
        encoding: 'utf8',
        cwd: repo,
        env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
      });

      /** A snapshot big enough that writing it is not instantaneous. */
      const snapshotOf = (marker) => ({
        v: 2,
        tabs: Array.from({ length: 120 }, (_, i) => ({
          id: `${marker}-${i}`,
          focus: 'ROOT',
          sel: null,
          mode: null,
          viewport: { x: i, y: -i, zoom: 1 },
          filter: {
            statuses: [],
            types: [],
            needsMe: false,
            frontier: false,
            touchedWithin: null,
            text: `${marker} `.repeat(40),
            neighbourhood: null,
          },
        })),
        activeId: `${marker}-0`,
        mru: [],
      });
      const OLD = snapshotOf('old');
      const NEW = snapshotOf('new');

      const started = start(home);
      const pid = started.line?.pid;
      const session = result(await rpc({ op: 'session.open', args: [] }));
      const opened = result(
        await rpc({ op: 'repo.open', args: [{ checkout: repo }], session: session?.session }),
      );
      const handle = opened?.handle;
      const stored = await rpc({
        op: 'view.write',
        args: [{ tabs: OLD }],
        session: session?.session,
        handle,
      });
      check(
        'the packaged service acknowledges an arrangement before the crash',
        started.line?.state === 'ready' && stored?.ok === true && typeof pid === 'number',
        `host ${JSON.stringify(started.line)}, write ${JSON.stringify(stored?.error)}`,
      );

      // The burst, and the kill inside it. Nothing is awaited before the
      // signal: the point is to land it while a write is in the driver.
      const burst = [];
      for (let i = 0; i < 24; i += 1) {
        burst.push(
          rpc({ op: 'view.write', args: [{ tabs: NEW }], session: session?.session, handle }),
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 12));
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone, which the check below reports */
      }
      const answers = await Promise.all(burst);
      await new Promise((resolve) => setTimeout(resolve, 250));
      check(
        'a SIGKILL lands mid-write: the service is gone and some writes were never answered',
        !alive(pid) && answers.some((a) => a?.ok !== true),
        `alive ${alive(pid)}, ok ${answers.filter((a) => a?.ok === true).length}/${answers.length}`,
      );

      // Cold, without the daemon: does the file itself come back?
      const { Database } = await import('bun:sqlite');
      const db = new Database(join(home, 'state.sqlite3'));
      const integrity = db.query('pragma integrity_check').all();
      const ladder = db
        .query("select name from sqlite_master where type = 'table' order by name")
        .all()
        .map((row) => row.name);
      const rows = db.query('select tab_snapshot from repository_views').all();
      db.close();
      let parsed = null;
      let parseFailed = false;
      try {
        parsed = rows.length === 1 ? JSON.parse(rows[0].tab_snapshot) : null;
      } catch {
        parseFailed = true;
      }
      check(
        'the killed database reopens intact, with one whole row and never a torn one',
        JSON.stringify(integrity) === JSON.stringify([{ integrity_check: 'ok' }]) &&
          ladder.includes('repository_views') &&
          ladder.includes('application_state') &&
          !parseFailed &&
          rows.length === 1,
        `integrity ${JSON.stringify(integrity)}, tables ${ladder.join(',')}, rows ${rows.length}, parsed ${!parseFailed}`,
      );
      check(
        'and it holds exactly the old value or the new one, never a mixture',
        JSON.stringify(parsed) === JSON.stringify(OLD) ||
          JSON.stringify(parsed) === JSON.stringify(NEW),
        `activeId ${parsed?.activeId}, tabs ${parsed?.tabs?.length}`,
      );

      // And the service agrees, which is the stronger claim: `view.read` reads
      // the document *strictly* and hands back a refusal for a shape this build
      // cannot read, so a half-written row would come back as `tabs: null`.
      const restarted = start(home);
      const session2 = result(await rpc({ op: 'session.open', args: [] }))?.session;
      const reopened = result(
        await rpc({ op: 'repo.open', args: [{ checkout: repo }], session: session2 }),
      );
      const view = result(
        await rpc({ op: 'view.read', args: [], session: session2, handle: reopened?.handle }),
      );
      check(
        'the service starts on it without maintenance and reads the row strictly',
        restarted.line?.state === 'ready' &&
          restarted.line?.epoch !== started.line?.epoch &&
          view?.refusal === null &&
          (JSON.stringify(view?.tabs) === JSON.stringify(OLD) ||
            JSON.stringify(view?.tabs) === JSON.stringify(NEW)),
        `host ${JSON.stringify(restarted.line)}, refusal ${JSON.stringify(view?.refusal)}, active ${view?.tabs?.activeId}`,
      );
      stop(home);
    }

    // 14i. Repositories opened through the shared service, from the packaged
    //      artifacts (`01M21W82GR`). Two things only a real service can show:
    //      an ordinary command in a *second* checkout of one repository going
    //      through the one home daemon, and two independent clones — with the
    //      same node IDs in them — staying entirely separate.
    {
      const home = join(scratch, 'svc-repos');
      mkdirSync(home, { recursive: true });
      const started = start(home);
      const cli = (cwd, ...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
          encoding: 'utf8',
          cwd,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
          },
        });
      const json = (res) => {
        try {
          return JSON.parse(res.stdout);
        } catch {
          return null;
        }
      };

      // A repository with a graph, reached through the service from the
      // checkout it was made in.
      const home1 = join(realpathSync(scratch), 'repo-one');
      execFileSync('git', ['init', '--quiet', home1]);
      execFileSync('git', ['-C', home1, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', home1, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', home1, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const inited = cli(home1, 'init', '--json');
      const made = json(cli(home1, 'create', 'feature', 'Through the service', '--json'));
      check(
        'the packaged CLI inits and writes a graph through the home service',
        started.line?.state === 'ready' && inited.status === 0 && typeof made?.id === 'string',
        `start ${JSON.stringify(started.line)}, init ${inited.status}, create ${JSON.stringify((cli(home1, 'ls').stdout ?? '').slice(0, 200))}`,
      );

      // A second checkout of that same repository — a linked worktree — is
      // one registration and one context, so `ork ls` there is the same graph.
      const worktree = join(realpathSync(scratch), 'repo-one-wt');
      execFileSync('git', ['-C', home1, 'worktree', 'add', '--quiet', worktree, '-b', 'side']);
      const fromWorktree = json(cli(worktree, 'ls', '--json'));
      check(
        'ork ls in a second checkout reads the same graph through the home daemon',
        (fromWorktree?.nodes ?? []).some((node) => node.id === made?.id),
        `worktree ls ${JSON.stringify((cli(worktree, 'ls').stdout ?? '').slice(0, 200))}`,
      );

      // Two independent clones with identical node IDs in them. They are two
      // repositories, so they are two registrations — no remote URL, branch
      // name or equal node ID transfers state between them.
      const clone = join(realpathSync(scratch), 'repo-one-clone');
      execFileSync('git', ['clone', '--quiet', home1, clone]);
      execFileSync('git', ['-C', clone, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', clone, 'config', 'user.name', 't']);
      const sharedInClone = json(cli(clone, 'ls', '--json'));
      const onlyInClone = json(cli(clone, 'create', 'feature', 'Only in the clone', '--json'));
      const backInOrigin = json(cli(home1, 'ls', '--json'));
      check(
        'two clones share node IDs and share nothing else',
        (sharedInClone?.nodes ?? []).some((node) => node.id === made?.id) &&
          typeof onlyInClone?.id === 'string' &&
          !(backInOrigin?.nodes ?? []).some((node) => node.id === onlyInClone?.id),
        `clone ls ${JSON.stringify(sharedInClone?.nodes?.map((n) => n.id))}, origin ls ${JSON.stringify(backInOrigin?.nodes?.map((n) => n.id))}`,
      );

      // And local state has exactly two live registrations for them: the
      // repository and its clone, with the worktree folded into the first.
      const listed = spawnSync(
        BUN,
        ['-e', `const {Database}=require('bun:sqlite');const db=new Database(${JSON.stringify(join(home, 'state.sqlite3'))},{readonly:true});console.log(JSON.stringify(db.query("select common_dir, availability from registrations").all()));`],
        { encoding: 'utf8' },
      );
      let rows = [];
      try {
        rows = JSON.parse(listed.stdout);
      } catch {
        /* reported below */
      }
      const live = rows.filter((row) => row.availability === 'available').map((row) => row.common_dir);
      check(
        'the two repositories are two registrations, and the worktree is not a third',
        live.includes(join(home1, '.git')) &&
          live.includes(join(clone, '.git')) &&
          !live.includes(join(worktree, '.git')),
        `registrations ${JSON.stringify(rows)}`,
      );
      stop(home);
    }

    // 14k. Claims through the packaged home daemon (`01M21W853G`). Two
    //      independent CLI invocations — separate processes, separate sessions,
    //      separate handles — race for one node, and exactly one wins. Then
    //      the release rules, on the artifacts a user actually runs.
    {
      const home = join(scratch, 'svc-claims');
      mkdirSync(home, { recursive: true });
      const started = start(home);
      const cli = (cwd, ...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
          encoding: 'utf8',
          cwd,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
          },
        });
      const json = (res) => {
        try {
          return JSON.parse(res.stdout);
        } catch {
          return null;
        }
      };

      const claimRepo = join(realpathSync(scratch), 'repo-claims');
      execFileSync('git', ['init', '--quiet', claimRepo]);
      execFileSync('git', ['-C', claimRepo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', claimRepo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', claimRepo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      cli(claimRepo, 'init', '--json');
      const ticket = json(cli(claimRepo, 'create', 'feature', 'Contested work', '--json'));

      // Two real processes, launched in parallel, each electing nothing and
      // both reaching the one elected service that is already running.
      const racers = await Promise.all(
        ['warboss', 'nob'].map(
          (owner) =>
            new Promise((resolve) => {
              const child = spawn(
                BUN,
                [join(resources, 'cli/ork.mjs'), 'claim', ticket.id, '--owner', owner, '--json'],
                {
                  cwd: claimRepo,
                  stdio: ['ignore', 'pipe', 'pipe'],
                  env: {
                    ...process.env,
                    ORK_HOME: home,
                    ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
                  },
                },
              );
              let out = '';
              child.stdout.on('data', (c) => (out += c.toString()));
              child.on('close', (status) => {
                let doc = null;
                try {
                  doc = JSON.parse(out);
                } catch {
                  /* reported below */
                }
                resolve({ doc, status });
              });
            }),
        ),
      );
      const won = racers.filter((r) => r.status === 0);
      const lost = racers.filter((r) => r.status !== 0);
      check(
        'two packaged CLI claims on one node have exactly one winner',
        won.length === 1 &&
          lost.length === 1 &&
          /^[0-9a-f]{64}$/.test(won[0]?.doc?.token ?? '') &&
          won[0]?.doc?.id === ticket.id &&
          lost[0]?.doc?.error?.code === 'ORK_CLAIM_CONFLICT' &&
          lost[0]?.doc?.owner === won[0]?.doc?.owner,
        `start ${JSON.stringify(started.line)}, racers ${JSON.stringify(racers)}`,
      );

      const token = won[0]?.doc?.token;
      const read = json(cli(claimRepo, 'claim', ticket.id, '--json'));
      const blockedMeta = cli(claimRepo, 'meta', ticket.id, 'claimed=', '--json');
      const staleRelease = cli(claimRepo, 'release', ticket.id, '--token', 'f'.repeat(64), '--json');
      check(
        'inspection recovers the claim, and neither metadata nor a stale token can end it',
        read?.owner === won[0]?.doc?.owner &&
          read?.token === token &&
          blockedMeta.status === 1 &&
          json(blockedMeta)?.error?.code === 'ORK_VALIDATION' &&
          staleRelease.status === 1 &&
          json(staleRelease)?.error?.code === 'ORK_CLAIM_TOKEN_MISMATCH' &&
          json(cli(claimRepo, 'claim', ticket.id, '--json'))?.token === token,
        `read ${JSON.stringify(read)}, meta ${blockedMeta.stdout}, stale ${staleRelease.stdout}`,
      );

      const released = json(cli(claimRepo, 'release', ticket.id, '--token', token, '--json'));
      const reclaimed = json(cli(claimRepo, 'claim', ticket.id, '--owner', 'nob', '--json'));
      const forced = json(cli(claimRepo, 'release', ticket.id, '--force', '--json'));
      check(
        'the holder releases with its token, and --force breaks a claim explicitly',
        released?.released === true &&
          released?.forced === false &&
          typeof reclaimed?.token === 'string' &&
          reclaimed.token !== token &&
          forced?.forced === true &&
          forced?.owner === 'nob' &&
          json(cli(claimRepo, 'claim', ticket.id, '--json'))?.claimed === false,
        `released ${JSON.stringify(released)}, reclaimed ${JSON.stringify(reclaimed)}, forced ${JSON.stringify(forced)}`,
      );

      // And the claim is graph state, not service state: end the service that
      // issued it, wait for the process to actually go, and let the next
      // command elect a fresh one — which is what a user's next `ork` does.
      const survivor = json(cli(claimRepo, 'claim', ticket.id, '--owner', 'warboss', '--json'));
      const oldService = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
      stop(home);
      for (let i = 0; i < 400 && alive(oldService.pid); i++) {
        await new Promise((r) => setTimeout(r, 25));
      }
      const afterRestart = json(cli(claimRepo, 'claim', ticket.id, '--json'));
      const newService = json(cli(claimRepo, 'daemon', 'status', '--json'));
      check(
        'a claim survives the service that issued it',
        !alive(oldService.pid) &&
          newService?.epoch !== undefined &&
          newService.epoch !== oldService.epoch &&
          afterRestart?.owner === 'warboss' &&
          afterRestart?.token === survivor?.token,
        `old ${oldService.epoch}, new ${JSON.stringify(newService?.epoch)}, after ${JSON.stringify(afterRestart)}`,
      );
      stop(home);
    }

    // 14l. Logical sessions on the packaged artifacts (`01M21W837V`): the
    //      credentials mode the chassis will use, and the two outcomes a
    //      script has to be able to tell apart by exit status alone.
    {
      const home = join(scratch, 'svc-sessions');
      mkdirSync(home, { recursive: true });
      const started = start(home);
      const sessRepo = join(realpathSync(scratch), 'sess-repo');
      execFileSync('git', ['init', '--quiet', sessRepo]);
      execFileSync('git', ['-C', sessRepo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', sessRepo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', sessRepo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const cli = (cwd, ...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
          encoding: 'utf8',
          cwd,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
          },
        });
      cli(sessRepo, 'init', '--json');

      // The exchange the chassis spawns this CLI for: one JSON line, then
      // exit. The elected service opens its loopback listener at start, so
      // there is always an endpoint to hand over.
      const creds = cli(sessRepo, 'ui-credentials');
      const lines = (creds.stdout ?? '').trim().split('\n');
      let endpoint = null;
      try {
        endpoint = JSON.parse(lines[0]);
      } catch {
        /* reported below */
      }
      check(
        'the packaged ork ui-credentials prints one JSON line with the loopback endpoint',
        started.line?.state === 'ready' &&
          creds.status === 0 &&
          lines.length === 1 &&
          endpoint?.ork === 'ui-credentials' &&
          endpoint?.ui?.port > 0 &&
          /^[0-9a-f]{48}$/.test(endpoint?.ui?.token ?? '') &&
          endpoint?.home === realpathSync(home),
        `exit ${creds.status}, stdout ${JSON.stringify((creds.stdout ?? '').slice(0, 300))}, stderr ${JSON.stringify((creds.stderr ?? '').slice(0, 300))}`,
      );

      // The credentials are real: the bearer authenticates on the loopback
      // listener, which binds 127.0.0.1 and nothing else.
      let served = null;
      try {
        const res = await fetch(`http://127.0.0.1:${endpoint.ui.port}/health`, {
          headers: { authorization: `Bearer ${endpoint.ui.token}` },
        });
        served = res.ok ? await res.json() : { status: res.status };
      } catch (err) {
        served = { error: String(err) };
      }
      check(
        'that bearer authenticates on the loopback listener it names',
        served?.ok === true && served?.home === realpathSync(home),
        `health ${JSON.stringify(served).slice(0, 300)}`,
      );

      // And it is written down nowhere: not in either health output, not in
      // the service diagnostics, not in the daemon's log (testing gate 13).
      let unauthenticated = null;
      try {
        const res = await fetch(`http://127.0.0.1:${endpoint.ui.port}/health`);
        unauthenticated = res.status;
      } catch (err) {
        unauthenticated = String(err);
      }
      const log = readFileSync(join(home, 'daemon.log'), 'utf8');
      const diagnostics = readFileSync(join(home, 'service.json'), 'utf8');
      const control = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'status', '--json'], {
        encoding: 'utf8',
        env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock') },
      });
      check(
        'and the bearer appears in no health output, no diagnostics and no log',
        unauthenticated === 401 &&
          !log.includes(endpoint.ui.token) &&
          !diagnostics.includes(endpoint.ui.token) &&
          !(control.stdout ?? '').includes(endpoint.ui.token),
        `unauthenticated ${unauthenticated}, log ${log.includes(endpoint.ui.token)}, diagnostics ${diagnostics.includes(endpoint.ui.token)}, status ${(control.stdout ?? '').includes(endpoint.ui.token)}`,
      );
      stop(home);
      for (let i = 0; i < 200 && alive(started.line?.pid ?? -1); i += 1) {
        await new Promise((r) => setTimeout(r, 25));
      }
    }

    // 14n. Conditional body saves through the packaged home daemon
    //      (`01M21W85DD`). Two independent CLI processes replace one body from
    //      one base: exactly one commits and the other is refused with
    //      ORK_BODY_CONFLICT carrying the text it protected. Then the two
    //      rules that make the precondition worth having — a replacement that
    //      names no version is refused, and metadata moving in between does
    //      not conflict a save.
    {
      const home = join(scratch, 'svc-body');
      mkdirSync(home, { recursive: true });
      const started = start(home);
      const bodyEnv = {
        ...process.env,
        ORK_HOME: home,
        ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
      };
      const cli = (cwd, ...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
          encoding: 'utf8',
          cwd,
          env: bodyEnv,
        });
      const json = (res) => {
        try {
          return JSON.parse(res.stdout);
        } catch {
          return null;
        }
      };

      const bodyRepo = join(realpathSync(scratch), 'repo-body');
      execFileSync('git', ['init', '--quiet', bodyRepo]);
      execFileSync('git', ['-C', bodyRepo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', bodyRepo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', bodyRepo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      cli(bodyRepo, 'init', '--json');
      const doc = json(cli(bodyRepo, 'create', 'doc', 'Contested body', '--body', 'the original', '--json'));
      const read = json(cli(bodyRepo, 'body', doc.id, '--json'));

      // The read carries body and version together, and the version is over
      // the text without the serializer's terminal newline.
      const plain = cli(bodyRepo, 'body', doc.id);
      check(
        'a packaged body read answers with the body and the version it is at',
        read?.body === 'the original' &&
          /^body-v1:[0-9a-f]{64}$/.test(read?.bodyVersion ?? '') &&
          plain.stdout === 'the original\n',
        `start ${JSON.stringify(started.line)}, read ${JSON.stringify(read)}, plain ${JSON.stringify(plain.stdout)}`,
      );

      // Two real processes, launched in parallel, both naming the one base.
      const racers = await Promise.all(
        ["warboss's edit", "nob's edit"].map(
          (text) =>
            new Promise((resolve) => {
              const child = spawn(
                BUN,
                [
                  join(resources, 'cli/ork.mjs'),
                  'body',
                  doc.id,
                  '--text',
                  text,
                  '--expect-body-version',
                  read.bodyVersion,
                  '--json',
                ],
                { cwd: bodyRepo, stdio: ['ignore', 'pipe', 'pipe'], env: bodyEnv },
              );
              let out = '';
              child.stdout.on('data', (c) => (out += c.toString()));
              child.on('close', (status) => {
                let parsed = null;
                try {
                  parsed = JSON.parse(out);
                } catch {
                  /* reported below */
                }
                resolve({ text, doc: parsed, status });
              });
            }),
        ),
      );
      const won = racers.filter((r) => r.status === 0);
      const lost = racers.filter((r) => r.status !== 0);
      const landed = json(cli(bodyRepo, 'body', doc.id, '--json'));
      check(
        'two packaged CLI body replacements from one base have exactly one winner',
        won.length === 1 &&
          lost.length === 1 &&
          lost[0]?.doc?.error?.code === 'ORK_BODY_CONFLICT' &&
          // The refusal hands back what it protected — the winner's text.
          lost[0]?.doc?.body === won[0]?.doc?.body &&
          lost[0]?.doc?.expected === read.bodyVersion &&
          landed?.body === won[0]?.doc?.body &&
          landed?.bodyVersion === lost[0]?.doc?.bodyVersion,
        `racers ${JSON.stringify(racers)}, landed ${JSON.stringify(landed)}`,
      );

      // A replacement that names no version at all, and the recovery the
      // refusal points at.
      const unconditional = cli(bodyRepo, 'body', doc.id, '--text', 'over the top', '--json');
      const recovered = cli(
        bodyRepo,
        'body',
        doc.id,
        '--text',
        `${landed.body} and mine`,
        '--expect-body-version',
        landed.bodyVersion,
        '--json',
      );
      check(
        'an unconditional replacement is refused, and the named version still works',
        unconditional.status === 1 &&
          json(unconditional)?.error?.code === 'ORK_PRECONDITION_REQUIRED' &&
          recovered.status === 0 &&
          json(cli(bodyRepo, 'body', doc.id, '--json'))?.body === `${landed.body} and mine`,
        `unconditional ${unconditional.stdout}, recovered ${recovered.stdout}`,
      );

      // Metadata is excluded from the version: a claim taken and a status
      // moved between the read and the save do not conflict it.
      const ticket = json(cli(bodyRepo, 'create', 'feature', 'A ticket', '--body', 'the plan', '--json'));
      const before = json(cli(bodyRepo, 'body', ticket.id, '--json'));
      cli(bodyRepo, 'claim', ticket.id, '--owner', 'warboss', '--json');
      cli(bodyRepo, 'status', ticket.id, 'active', '--json');
      cli(bodyRepo, 'retitle', ticket.id, 'A renamed ticket', '--json');
      const saved = cli(
        bodyRepo,
        'body',
        ticket.id,
        '--text',
        'the plan, revised',
        '--expect-body-version',
        before.bodyVersion,
        '--json',
      );
      check(
        'a claim, a status and a title between read and save do not conflict the body',
        saved.status === 0 &&
          json(saved)?.body === 'the plan, revised' &&
          json(saved)?.title === 'A renamed ticket',
        `before ${JSON.stringify(before)}, saved ${saved.stdout}${saved.stderr}`,
      );

      // 14n (continued). Draft reconciliation (`01M21W87H9`), against the
      //      refusals a packaged daemon really answers with. The editor's rule
      //      is a comparison of canonical representations, and what it needs
      //      is exactly what the refusal carries: the stored body, the version
      //      it is at, and the version the save named. So the rule is applied
      //      here to real payloads — the loser of the race above, and two
      //      saves contrived to land on the other two outcomes.
      const canonical = (text) => text.replace(/\r\n/g, '\n').replace(/\s+$/, '');
      /** The editor's three-way decision, over one refusal. */
      const reconcile = (draft, base, refusal) =>
        canonical(draft) === canonical(refusal.body)
          ? 'saved'
          : refusal.bodyVersion === base
            ? 'resume'
            : 'recovered';

      // The loser of the race: its text is neither what is stored nor what it
      // was written against, so the editor keeps it as a recovery copy — and
      // the refusal carried everything that decision needs.
      const loserText = lost[0]?.text ?? null;
      const loserSees = lost[0]?.doc ?? {};
      const loserOutcome =
        loserText === null ? 'unknown' : reconcile(loserText, read.bodyVersion, loserSees);

      // The same node, saved again from the *stale* base with the text that
      // actually landed: refused all the same, and the refusal says the stored
      // text is already this draft — the outcome that resolves as saved.
      const echoed = cli(
        bodyRepo,
        'body',
        doc.id,
        '--text',
        `${landed.body} and mine`,
        '--expect-body-version',
        read.bodyVersion,
        '--json',
      );
      const echoedRefusal = json(echoed) ?? {};
      const echoedOutcome = reconcile(
        `${landed.body} and mine`,
        read.bodyVersion,
        echoedRefusal,
      );
      check(
        'the packaged refusal carries what reconciliation decides on, and the loser keeps its text',
        loserOutcome === 'recovered' &&
          // The text that lost is still the text that lost: nothing in the
          // refusal path rewrote or truncated it, and it is not what landed.
          loserText !== null &&
          canonical(loserText) !== canonical(landed.body) &&
          typeof loserSees.body === 'string' &&
          /^body-v1:[0-9a-f]{64}$/.test(loserSees.bodyVersion ?? '') &&
          loserSees.expected === read.bodyVersion &&
          echoed.status === 1 &&
          echoedRefusal.error?.code === 'ORK_BODY_CONFLICT' &&
          echoedOutcome === 'saved',
        `loser ${JSON.stringify(loserSees)} -> ${loserOutcome}, echoed ${echoed.stdout} -> ${echoedOutcome}`,
      );

      // And the text that lost is not lost: naming the version the node is at
      // now is exactly what the reader does after copying it back in, and it
      // lands.
      const current = json(cli(bodyRepo, 'body', doc.id, '--json'));
      const resolvedSave = cli(
        bodyRepo,
        'body',
        doc.id,
        '--text',
        `${current.body}\n\n${loserText}`,
        '--expect-body-version',
        current.bodyVersion,
        '--json',
      );
      const afterResolve = json(cli(bodyRepo, 'body', doc.id, '--json'));
      check(
        'a recovered draft lands once the reader names the version the node is at',
        resolvedSave.status === 0 &&
          afterResolve?.body === `${current.body}\n\n${loserText}` &&
          afterResolve?.body.includes(loserText),
        `resolved ${resolvedSave.stdout}${resolvedSave.stderr}, after ${JSON.stringify(afterResolve)}`,
      );
      stop(home);
    }

    // 14m. A create whose reply is lost after it commits: exit 3, and no
    //      duplicate. The daemon's declared seam drops the answer *after* the
    //      work is done, which is exactly the state "outcome unknown"
    //      describes and the one a CLI must never resolve by sending again.
    {
      const home = join(scratch, 'svc-unknown');
      mkdirSync(home, { recursive: true });
      const lossRepo = join(realpathSync(scratch), 'loss-repo');
      execFileSync('git', ['init', '--quiet', lossRepo]);
      execFileSync('git', ['-C', lossRepo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', lossRepo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', lossRepo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const dropping = spawnSync(HOST, ['start', '--repo', lossRepo, '--bun', BUN], {
        encoding: 'utf8',
        env: {
          ...process.env,
          ORK_HOME: home,
          ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
          ORK_DROP_REPLY_AFTER: 'create',
        },
      });
      let hostLine = null;
      try {
        hostLine = JSON.parse((dropping.stdout ?? '').split('\n')[0]);
      } catch {
        /* reported below */
      }
      const cli = (...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
          encoding: 'utf8',
          cwd: lossRepo,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
          },
        });
      cli('init', '--json');
      const lost = cli('create', 'feature', 'Committed but unheard', '--json');
      let unknown = {};
      try {
        unknown = JSON.parse(lost.stdout).error ?? {};
      } catch {
        /* reported below */
      }
      let listed = { nodes: [] };
      try {
        listed = JSON.parse(cli('ls', '--json').stdout);
      } catch {
        /* reported below */
      }
      const made = (listed.nodes ?? []).filter((node) => node.title === 'Committed but unheard');
      check(
        'a create whose reply is lost exits 3 with ORK_UNKNOWN_OUTCOME and is not sent twice',
        hostLine?.state === 'ready' &&
          lost.status === 3 &&
          unknown.code === 'ORK_UNKNOWN_OUTCOME' &&
          made.length === 1,
        `exit ${lost.status}, error ${JSON.stringify(unknown)}, made ${made.length}`,
      );

      // The other side of the same rule: a rejection that definitely landed
      // before anything was admitted is a failure, not an unknown, and exits 1.
      const definitive = spawnSync(
        BUN,
        [join(resources, 'cli/ork.mjs'), 'create', 'feature', 'Never admitted', '--json'],
        {
          encoding: 'utf8',
          cwd: lossRepo,
          env: {
            ...process.env,
            ORK_HOME: home,
            ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
            ORK_SOCKET: join(scratch, 'nothing-here.sock'),
          },
        },
      );
      let refusal = {};
      try {
        refusal = JSON.parse(definitive.stdout).error ?? {};
      } catch {
        /* reported below */
      }
      check(
        'and a refusal before admission exits 1, never 3',
        definitive.status === 1 && refusal.code === 'ORK_SOCKET_OVERRIDE_STALE',
        `exit ${definitive.status}, error ${JSON.stringify(refusal)}`,
      );
      stop(home);
    }

    // 14i-bis. The supervised runner, on the packaged artifacts: a blocked
    //      git child holds the repository lock past the daemon and past the
    //      host, a fresh starter is refused rather than taking over, and the
    //      lock is free the moment the child exits (specification
    //      `01M21RJYQP`, decision 2; release gate 1).
    {
      const home = join(scratch, 'svc-git-fence');
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const repo = join(realpathSync(scratch), 'fence-repo');
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const common = join(repo, '.git');
      const lockFile = join(common, 'ork', 'repo.lock');
      mkdirSync(join(common, 'ork'), { recursive: true });
      writeFileSync(lockFile, '');
      const homeLock = join(home, 'service.lock');
      writeFileSync(homeLock, '');

      // A `git` that blocks until a file appears: a commit caught mid-write,
      // held still long enough to kill everything above it.
      const bin = join(scratch, 'fence-bin');
      mkdirSync(bin, { recursive: true });
      const gate = join(scratch, 'fence-gate');
      const gitPidFile = join(scratch, 'fence-git-pid');
      writeFileSync(
        join(bin, 'git'),
        [
          '#!/bin/sh',
          ...GIT_VERB_SH,
          'if [ "$verb" = "status" ]; then',
          '  echo "$$" > "' + gitPidFile + '"',
          '  while [ ! -e "' + gate + '" ]; do sleep 0.05; done',
          '  exit 0',
          'fi',
          'exec /usr/bin/git "$@"',
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      // The two locks, taken in a separate process so it can be SIGKILLed:
      // fd 3 is the home lock and fd 4 the repository lock, which is exactly
      // the shape the daemon hands the runner (packages/core/src/descriptors.ts).
      const holderSrc = join(scratch, 'fence-holder.mjs');
      writeFileSync(
        holderSrc,
        [
          "import { openSync } from 'node:fs';",
          "import { spawn } from 'node:child_process';",
          "import { dlopen, FFIType, suffix } from 'bun:ffi';",
          "const libc = dlopen(`libSystem.${suffix}`, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });",
          'const [host, homeLock, repoLock, cwd] = process.argv.slice(2);',
          "const home = openSync(homeLock, 'a', 0o600);",
          "const repo = openSync(repoLock, 'a', 0o600);",
          'if (libc.symbols.flock(home, 2 | 4) !== 0 || libc.symbols.flock(repo, 2 | 4) !== 0) process.exit(1);',
          "spawn(host, ['run-git', '--cwd', cwd, '--home-lock-fd', '3', '--repo-lock-fd', '4', '--', 'status'], {",
          "  stdio: ['ignore', 'ignore', 'ignore', home, repo],",
          '});',
          "process.stdout.write(JSON.stringify({ ok: true, pid: process.pid }) + '\\n');",
          'await new Promise(() => {});',
          '',
        ].join('\n'),
      );

      const holder = spawn(BUN, [holderSrc, HOST, homeLock, lockFile, repo], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ORK_HOME: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const started = await firstLine(holder, 20_000);

      /** Is the repository lock held by anyone? Take it and give it back. */
      const heldByAnyone = () => {
        const probe = spawnSync(
          BUN,
          [
            '-e',
            [
              "const { openSync, closeSync } = require('node:fs');",
              "const { dlopen, FFIType, suffix } = require('bun:ffi');",
              "const libc = dlopen(`libSystem.${suffix}`, { flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 } });",
              `const fd = openSync(${JSON.stringify(lockFile)}, 'a', 0o600);`,
              'const held = libc.symbols.flock(fd, 2 | 4) !== 0;',
              'closeSync(fd);',
              'process.exit(held ? 3 : 0);',
            ].join('\n'),
          ],
          { encoding: 'utf8' },
        );
        return probe.status === 3;
      };

      const settle = async (want, ms = 20_000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          if (heldByAnyone() === want) return true;
          await new Promise((done) => setTimeout(done, 50));
        }
        return heldByAnyone() === want;
      };

      let blocked = false;
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline && !blocked) {
        blocked = existsSync(gitPidFile);
        if (!blocked) await new Promise((done) => setTimeout(done, 50));
      }
      check(
        'the packaged host runs a git child with both lock descriptors inherited',
        started?.ok === true && blocked,
        `holder ${JSON.stringify(started)}, blocked ${blocked}`,
      );

      const gitPid = blocked ? Number(readFileSync(gitPidFile, 'utf8').trim()) : 0;
      holder.kill('SIGKILL');
      const heldAfterDaemon = await settle(true, 5_000);
      // The runner is the git child's parent; ending it must change nothing.
      let hostPid = 0;
      try {
        hostPid = Number(
          execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(gitPid)], { encoding: 'utf8' }).trim(),
        );
      } catch {
        /* reported by the check below */
      }
      if (hostPid > 0) {
        try {
          process.kill(hostPid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }
      const heldAfterHost = await settle(true, 5_000);
      check(
        'a blocked git child keeps the repository lock after the daemon and the host are killed',
        heldAfterDaemon && heldAfterHost && alive(gitPid),
        `daemon ${heldAfterDaemon}, host ${heldAfterHost} (pid ${hostPid}), git alive ${alive(gitPid)}`,
      );

      // A fresh starter at this home is told the repository is owned
      // elsewhere. There is no timeout that turns that into a takeover.
      const fresh = spawnSync(
        BUN,
        [join(resources, 'cli/ork.mjs'), '--repo', repo, 'ls', '--json'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            ORK_HOME: join(scratch, 'svc-git-fence-other'),
            ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
          },
        },
      );
      check(
        'and a fresh starter is refused the repository rather than taking it over',
        fresh.status !== 0 && /ORK_REPO_OWNED_ELSEWHERE|owned|lock/i.test(fresh.stderr + fresh.stdout),
        `exit ${fresh.status}, ${JSON.stringify((fresh.stderr || fresh.stdout).slice(0, 300))}`,
      );

      writeFileSync(gate, 'go');
      const freed = await settle(false, 20_000);
      check(
        'and the repository lock is free the moment the git child exits',
        freed,
        `still held after the child was released (git pid ${gitPid})`,
      );
    }

    // 14i-ter. Independent repository lanes on the packaged artifacts
    //      (`01M21W83YT`). One home daemon, two repositories, and a `git push`
    //      in the first one held still: the second must go on reading, writing
    //      and registering while it is held, which is the whole of "another
    //      repository's slow Git operation does not block mine" (specification
    //      `01M21RJYQP`, decision 3; testing gate 2).
    {
      const home = join(scratch, 'svc-lanes');
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], {
        encoding: 'utf8',
      }).trim();

      // A `git` that holds a push in one named directory and is the real git
      // everywhere else. It reads *which* directory from a file rather than
      // the environment, so the daemon can be started long before the stall is
      // armed — the daemon inherits this PATH, and the stall arrives later.
      const bin = join(scratch, 'lanes-bin');
      mkdirSync(bin, { recursive: true });
      const stallConf = join(scratch, 'lanes-stall-dir');
      const stallGate = join(scratch, 'lanes-stall-gate');
      const stallMark = join(scratch, 'lanes-stall-mark');
      writeFileSync(
        join(bin, 'git'),
        [
          '#!/bin/sh',
          ...GIT_VERB_SH,
          `if [ "$verb" = "push" ] && [ -f "${stallConf}" ] && [ "$PWD" = "$(cat ${stallConf})" ]; then`,
          `  echo "$$" > "${stallMark}"`,
          `  while [ ! -e "${stallGate}" ]; do sleep 0.05; done`,
          'fi',
          `exec ${realGit} "$@"`,
          '',
        ].join('\n'),
        { mode: 0o755 },
      );

      const env = {
        ...process.env,
        ORK_HOME: home,
        ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
        PATH: `${bin}:${process.env.PATH ?? ''}`,
      };
      const cli = (cwd, ...args) =>
        spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], { encoding: 'utf8', cwd, env });
      const jsonOf = (res) => {
        try {
          return JSON.parse(res.stdout);
        } catch {
          return null;
        }
      };

      const mkrepo = (name) => {
        const dir = join(realpathSync(scratch), name);
        execFileSync('git', ['init', '--quiet', dir]);
        execFileSync('git', ['-C', dir, 'config', 'user.email', 't@t']);
        execFileSync('git', ['-C', dir, 'config', 'user.name', 't']);
        execFileSync('git', ['-C', dir, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
        return dir;
      };
      const slow = mkrepo('lanes-slow');
      const busy = mkrepo('lanes-busy');
      // The first command starts the home service, through the native host,
      // with this PATH — which is what puts the blocking git under the daemon.
      const initSlow = cli(slow, 'init', '--json');
      const initBusy = cli(busy, 'init', '--json');

      // An origin the push can reach, so `sync` gets as far as the push this
      // shim holds rather than stopping at "no origin remote".
      const bare = join(realpathSync(scratch), 'lanes-remote.git');
      execFileSync('git', ['init', '--bare', '--quiet', bare]);
      const slowData = join(slow, '.git', 'ork', 'worktree');
      execFileSync('git', ['-C', slowData, 'remote', 'add', 'origin', bare]);
      writeFileSync(stallConf, slowData);

      // Accepted, and then stuck inside `git push` under the supervised
      // runner. Deliberately not waited for.
      const syncing = spawn(BUN, [join(resources, 'cli/ork.mjs'), 'sync', '--json'], {
        cwd: slow,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stalled = false;
      const stallDeadline = Date.now() + 60_000;
      while (Date.now() < stallDeadline && !stalled) {
        stalled = existsSync(stallMark);
        if (!stalled) await new Promise((done) => setTimeout(done, 50));
      }

      // Everything the second repository does while the first is held.
      const made = jsonOf(cli(busy, 'create', 'feature', 'The other lane', '--json'));
      const listed = cli(busy, 'ls', '--json');
      const third = mkrepo('lanes-third');
      const initThird = cli(third, 'init', '--json');
      check(
        'a stalled git child in one repository blocks no other repository',
        initSlow.status === 0 &&
          initBusy.status === 0 &&
          stalled &&
          typeof made?.id === 'string' &&
          listed.status === 0 &&
          listed.stdout.includes(made?.id ?? 'no id') &&
          initThird.status === 0,
        `stalled ${stalled}, create ${JSON.stringify(made)}, ls ${listed.status}, third ${initThird.status} ${initThird.stderr?.slice(0, 200)}`,
      );

      writeFileSync(stallGate, 'go');
      const synced = await new Promise((done) => {
        let out = '';
        syncing.stdout.on('data', (chunk) => {
          out += String(chunk);
        });
        syncing.on('exit', (code) => done({ code, out }));
        setTimeout(() => done({ code: null, out }), 60_000);
      });
      check(
        'and the held operation finishes on its own lane once its git child is released',
        synced.code === 0,
        `sync exit ${synced.code}, ${JSON.stringify(synced.out.slice(0, 300))}`,
      );
      stop(home);
    }

    // 14j. A service that cannot finish starting records why, and lets go.
    //      An unbindable socket — a directory sitting on the name — is the
    //      specification's own example, and the marker is what stops an
    //      already-open window restarting it forever.
    {
      const home = join(scratch, 'svc-startup-failure');
      mkdirSync(join(home, 'daemon.sock'), { recursive: true });
      const failed = host(home, 'start', '--repo', svcRepo, '--bun', BUN, '--wait-ms', '4000');
      let doc = null;
      try {
        doc = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8'));
      } catch {
        /* reported below */
      }
      const observed = host(home, 'status');
      check(
        'a service that cannot start records a startup-failure marker with its reason',
        failed.status === 1 &&
          doc?.stop?.kind === 'startup-failure' &&
          typeof doc?.stop?.reason === 'string' &&
          doc.stop.reason.length > 0,
        `start ${JSON.stringify(failed.line)}, marker ${JSON.stringify(doc?.stop)}`,
      );
      check(
        'and releases its locks, so the home reads as stopped',
        observed.line?.state === 'stopped' && observed.line?.stopKind === 'startup-failure',
        `status ${JSON.stringify(observed.line)}`,
      );
    }
  }

  // 15. The chassis's own exchange, on the packaged artifacts: joining this
  //     home's service and getting the UI's loopback credentials out of the
  //     CLI's credentials mode.
  //
  //     "Run packaged UI credential discovery against an already-running daemon
  //     at a home whose socket path exceeds 104 bytes, including a second
  //     launch of the application, so the exchange is proven for the chassis and
  //     not only for Bun-to-Bun traffic" (testing gate 1). The chassis has no
  //     socket client of its own and cannot grow one; these two commands — the
  //     host, then the CLI — are the whole of what a launch does.
  {
    const HOST = join(resources, 'host/ork-service-host');
    const deep = join(
      realpathSync(scratch),
      'a-home-whose-socket-path-is-comfortably-past-the-hundred-and-four-byte-sun-path-field',
      'nested-another-level-so-there-is-no-doubt-at-all-about-it',
    );
    mkdirSync(deep, { recursive: true, mode: 0o700 });
    check(
      'the long home really is past sun_path',
      join(deep, 'daemon.sock').length > 104,
      `${join(deep, 'daemon.sock').length} bytes`,
    );
    const longRepo = join(realpathSync(scratch), 'long-repo');
    execFileSync('git', ['init', '--quiet', longRepo]);
    execFileSync('git', ['-C', longRepo, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', longRepo, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', longRepo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    initRepo(longRepo, deep);

    const inHome = (extra = {}) => ({
      ...process.env,
      ORK_HOME: deep,
      ORK_BUN: BUN,
      ORK_ATC_EVENTS_SOCKET: join(scratch, 'no-atc.sock'),
      ...extra,
    });
    /** One launch of the chassis, in two children and nothing else. */
    const launch = (stopSequence) => {
      const elect = spawnSync(
        HOST,
        [
          'start',
          '--repo',
          longRepo,
          '--bun',
          BUN,
          ...(stopSequence === undefined ? [] : ['--stop-sequence', String(stopSequence)]),
        ],
        { encoding: 'utf8', env: inHome() },
      );
      let report = null;
      try {
        report = JSON.parse((elect.stdout ?? '').split('\n')[0]);
      } catch {
        /* reported by the caller */
      }
      if (report?.state !== 'ready') return { report, credentials: null };
      const asked = spawnSync(
        BUN,
        [join(resources, 'cli/ork.mjs'), '--repo', longRepo, 'ui-credentials'],
        { encoding: 'utf8', env: inHome() },
      );
      let credentials = null;
      try {
        credentials = JSON.parse((asked.stdout ?? '').split('\n').filter(Boolean).at(-1));
      } catch {
        /* reported by the caller */
      }
      return { report, credentials, stderr: asked.stderr ?? '' };
    };

    const first = launch();
    check(
      'a first launch elects the service and gets its loopback credentials',
      first.credentials?.ui?.port > 0 &&
        typeof first.credentials?.ui?.token === 'string' &&
        first.credentials.ui.token.length > 0 &&
        first.credentials.home === deep,
      `report ${JSON.stringify(first.report)}, credentials ${JSON.stringify(first.credentials)}`,
    );
    // The credentials are usable, which is the only thing that makes them
    // credentials: the loopback listener they name accepts that bearer.
    const answered = spawnSync(
      'curl',
      [
        '-s',
        '-o',
        '/dev/null',
        '-w',
        '%{http_code}',
        '-H',
        `authorization: Bearer ${first.credentials?.ui?.token}`,
        `http://127.0.0.1:${first.credentials?.ui?.port}/health`,
      ],
      { encoding: 'utf8' },
    );
    check(
      'the bearer they name authenticates on the loopback listener they name',
      answered.stdout === '200',
      `http ${answered.stdout}`,
    );

    /**
     * How many daemons are serving `home` right now.
     *
     * Counted in this process rather than in a shell pipeline: a `sh -c` whose
     * own command line names both the entry and the home shows up in `ps` and
     * counts itself, which is a false positive that would make "no second
     * daemon" pass for the wrong reason.
     */
    const daemonsFor = (home) =>
      (spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout ?? '')
        .split('\n')
        .filter((row) => row.includes('daemon/main.mjs') && row.includes(`--home ${home}`))
        .length;

    const second = launch();
    check(
      'a second launch joins the service that is already running, and starts none',
      second.credentials?.ui?.port === first.credentials?.ui?.port &&
        second.report?.elected === false &&
        daemonsFor(deep) === 1,
      `first ${JSON.stringify(first.credentials?.ui)}, second ${JSON.stringify(second.credentials?.ui)}, ` +
        `elected ${second.report?.elected}, daemons ${daemonsFor(deep)}`,
    );

    // Now the intentional stop, and the comparison the host makes again under
    // the home lock. `ork daemon stop` records the sequence durably; a launch
    // that still remembers the sequence from *before* it must not bring the
    // service back, however its notification fared.
    const stopped = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
      encoding: 'utf8',
      env: inHome(),
    });
    const marker = JSON.parse(readFileSync(join(deep, 'service.json'), 'utf8')).stop;
    check(
      'ork daemon stop drains the service and records the sequence durably',
      stopped.status === 0 && marker?.sequence >= 1 && marker?.kind === 'graceful',
      `exit ${stopped.status}, marker ${JSON.stringify(marker)}`,
    );

    const refused = launch(marker.sequence - 1);
    check(
      'an automatic restart across that stop is refused under the home lock, and starts nothing',
      refused.report?.error?.code === 'ORK_INTENTIONAL_STOP' &&
        refused.credentials === null &&
        daemonsFor(deep) === 0,
      `report ${JSON.stringify(refused.report)}, daemons ${daemonsFor(deep)}`,
    );

    // And Reconnect — which adopts the sequence it can now see — starts
    // normally, at the same long path, which is the second half of gate 1.
    const reconnected = launch(marker.sequence);
    check(
      'Reconnect adopts the recorded sequence and elects again, at the long path',
      reconnected.report?.state === 'ready' &&
        reconnected.credentials?.ui?.port > 0 &&
        daemonsFor(deep) === 1,
      `report ${JSON.stringify(reconnected.report)}, credentials ${JSON.stringify(reconnected.credentials)}`,
    );
  }

  // 16. Tethers through the packaged CLI, in two repositories, against a fake
  //     atc — the packaged half of testing gate 9's "race tether acquisition /
  //     retether across repositories. Destination conflict must preserve both
  //     bindings."
  //
  //     A tether is repository-qualified now (`01M21W88E2`), so the scenario
  //     that matters is the one a single-repository suite cannot run: one
  //     agent session, two repositories, and both first-wins refusals crossing
  //     the boundary. The atc here is a socket this script owns; nothing in
  //     this file ever addresses the user's real one.
  {
    const home = join(scratch, 'tether-home');
    const atcPath = join(scratch, 'fake-atc.sock');
    mkdirSync(home, { recursive: true, mode: 0o700 });

    const descriptor = (id, agentSessionID) => ({
      id,
      name: `s-${id}`,
      cwd: '/tmp',
      state: 'running',
      unread: false,
      lastMsg: 'working',
      agent: 'claude',
      pinned: false,
      lastAttachedAt: 0,
      repoRoot: '/tmp',
      namedBy: 'auto',
      createdAt: 0,
      kind: 'pty',
      alive: true,
      canEject: false,
      agentSessionID,
    });
    const snapshot = [
      JSON.stringify({ v: 3, ev: 'SessionAdded', session: descriptor('s1', 'uuid-1') }) + '\n',
      JSON.stringify({ v: 3, ev: 'SessionAdded', session: descriptor('s2', 'uuid-2') }) + '\n',
    ];
    const atc = net.createServer((conn) => {
      conn.on('error', () => {});
      for (const line of snapshot) conn.write(line);
    });
    await new Promise((resolve, reject) => {
      atc.once('error', reject);
      atc.listen(atcPath, resolve);
    });

    const env = (extra = {}) => ({
      ...process.env,
      ORK_HOME: home,
      ORK_BUN: BUN,
      ORK_ATC_EVENTS_SOCKET: atcPath,
      ATC_SESSION_ID: '',
      ...extra,
    });
    const cli = (args, extra = {}) => {
      const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
        encoding: 'utf8',
        env: env(extra),
      });
      // The whole of stdout, not its last line: `--json` output here is a
      // pretty-printed document, so the last line of a successful create is
      // a closing brace and nothing else.
      let json = null;
      try {
        json = JSON.parse(res.stdout ?? '');
      } catch {
        /* the caller reports what it got */
      }
      return { ...res, json };
    };

    const repos = ['tether-a', 'tether-b'].map((name) => {
      const repo = join(realpathSync(scratch), name);
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const made = cli(['--repo', repo, 'init', '--json']);
      return { repo, ok: made.status === 0 };
    });
    check(
      'two repositories, initialized through the packaged CLI on one home',
      repos.every((r) => r.ok),
      'init failed',
    );
    const [A, B] = repos.map((r) => r.repo);

    const nodeA = cli(['--repo', A, 'create', 'feature', 'Alpha slice', '--json']).json?.id;
    const nodeB = cli(['--repo', B, 'create', 'feature', 'Beta slice', '--json']).json?.id;

    // The service was elected by those commands and is connecting to the fake
    // atc as they run; a tether before it has is ORK_NO_ATC or an id atc has
    // not been asked about yet, neither of which is what this scenario is
    // about. The wait is a real `await`, not the blocking spin the rest of
    // this script uses: the fake atc listens *in this process*, so a scenario
    // that never yields is one whose atc never accepts a connection.
    let first = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      first = cli(['--repo', A, 'tether', nodeA, '--json'], { ATC_SESSION_ID: 's1' });
      const code = first.json?.error?.code;
      if (first.status === 0 || (code !== 'ORK_NO_ATC' && code !== 'ORK_NO_ATC_SESSION')) break;
    }
    check(
      'the packaged CLI tethers a session to repository A, resolved to its durable UUID',
      first?.status === 0 && first.json?.agentSessionID === 'uuid-1' && first.json?.verified === true,
      `tether ${JSON.stringify(first?.json)} ${first?.stderr ?? ''}`,
    );

    const crossed = cli(['--repo', B, 'tether', nodeB, '--json'], { ATC_SESSION_ID: 's1' });
    check(
      'the same session in the other repository is refused ORK_TETHERED',
      crossed.status === 1 && crossed.json?.error?.code === 'ORK_TETHERED',
      `refusal ${JSON.stringify(crossed.json)}`,
    );

    const moved = cli(['--repo', B, 'tether', nodeB, '--retether', '--json'], {
      ATC_SESSION_ID: 's1',
    });
    check(
      '--retether moves that binding across the repository boundary',
      moved.status === 0 && moved.json?.moved === true && moved.json?.node === nodeB,
      `retether ${JSON.stringify(moved.json)}`,
    );

    const second = cli(['--repo', A, 'tether', nodeA, '--json'], { ATC_SESSION_ID: 's2' });
    const held = cli(['--repo', B, 'tether', nodeB, '--retether', '--json'], {
      ATC_SESSION_ID: 's2',
    });
    check(
      'a retether onto a node another session holds is refused ORK_TETHER_HELD',
      second.status === 0 && held.status === 1 && held.json?.error?.code === 'ORK_TETHER_HELD',
      `second ${JSON.stringify(second.json)}, held ${JSON.stringify(held.json)}`,
    );

    const listed = cli(['--repo', A, 'tethers', '--json']);
    const rows = listed.json?.tethers ?? [];
    const byAgent = Object.fromEntries(rows.map((row) => [row.agentSessionID, row]));
    const mine = byAgent['uuid-1'] ?? null;
    const theirs = byAgent['uuid-2'] ?? null;
    check(
      'both bindings stand, in two repositories, after the refusal',
      mine?.node === nodeB &&
        theirs?.node === nodeA &&
        mine.registration !== theirs.registration,
      `tethers ${JSON.stringify(rows)}`,
    );

    // An identical binding, again: a no-op success, so a restarted worker can
    // run its tether step twice.
    const again = cli(['--repo', B, 'tether', nodeB, '--json'], { ATC_SESSION_ID: 's1' });
    check(
      'repeating the identical binding is a no-op success',
      again.status === 0 && again.json?.noop === true,
      `again ${JSON.stringify(again.json)}`,
    );

    spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
      encoding: 'utf8',
      env: env(),
    });
    await new Promise((resolve) => atc.close(resolve));
  }

  // 17. Navigation through the packaged CLI: the three answers `ork zoom` can
  //     give, against a real service and a socket standing in for a window.
  //
  //     This is the packaged half of testing gate 9's "zoom works with Follow
  //     off and reports no UI", plus the deadline decision 4 puts on it. The
  //     five-second wait is spent for real rather than shortened by a seam:
  //     the number is the contract, and a seam would prove a different one.
  {
    const home = join(scratch, 'nav-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = (extra = {}) => ({
      ...process.env,
      ORK_HOME: home,
      ORK_BUN: BUN,
      // A home of this run's own, with no atc: navigation is independent of
      // Follow and of the fleet, which is the point of the command.
      ORK_ATC_EVENTS_SOCKET: join(scratch, 'nav-no-atc.sock'),
      ATC_SESSION_ID: '',
      ...extra,
    });
    const cli = (args, extra = {}) => {
      const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
        encoding: 'utf8',
        env: env(extra),
      });
      let json = null;
      try {
        json = JSON.parse(res.stdout ?? '');
      } catch {
        /* the caller reports what it got */
      }
      return { ...res, json };
    };
    /** The same command, not waited on: a zoom this script has to answer. */
    const zoomAsync = (args) =>
      new Promise((resolve) => {
        const child = spawn(BUN, [join(resources, 'cli/ork.mjs'), ...args], { env: env() });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => (stdout += chunk));
        child.stderr.on('data', (chunk) => (stderr += chunk));
        child.on('close', (status) => {
          let json = null;
          try {
            json = JSON.parse(stdout);
          } catch {
            /* the caller reports what it got */
          }
          resolve({ status, stdout, stderr, json });
        });
      });

    const repo = join(realpathSync(scratch), 'nav-a');
    execFileSync('git', ['init', '--quiet', repo]);
    execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
    execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
    execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    cli(['--repo', repo, 'init', '--json']);
    const node = cli(['--repo', repo, 'create', 'feature', 'Point at me', '--json']).json?.id;

    // No window: refused before anything is issued, and nothing is launched.
    const nobody = cli(['--repo', repo, 'zoom', node, '--json']);
    check(
      'zoom with no window attached is ORK_NO_UI, and launches nothing',
      nobody.status === 1 && nobody.json?.error?.code === 'ORK_NO_UI',
      `zoom ${JSON.stringify(nobody.json)} ${nobody.stderr ?? ''}`,
    );

    // A window, as far as the service can tell: a session and an attached
    // stream on the loopback listener, reached through the same credentials
    // exchange the chassis uses.
    const credentials = cli(['ui-credentials']).json;
    const endpoint = `http://127.0.0.1:${credentials?.ui?.port}`;
    const post = async (body) => {
      const res = await fetch(`${endpoint}/rpc`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${credentials.ui.token}`,
          'x-ork-build': credentials.build,
        },
        body: JSON.stringify(body),
      });
      return res.json();
    };
    const opened = await post({ op: 'session.open', args: [] });
    const session = opened?.result?.session;
    const socket = new WebSocket(
      `ws://127.0.0.1:${credentials.ui.port}/ws?token=${encodeURIComponent(
        credentials.ui.token,
      )}&build=${encodeURIComponent(credentials.build)}`,
    );
    /** What the window answers with, or null for the window that says nothing. */
    let answer = 'navigated';
    const commands = [];
    const attached = new Promise((resolve) => {
      socket.addEventListener('message', (message) => {
        const event = JSON.parse(message.data);
        if (event.type === 'session.attached') resolve();
        if (event.type !== 'navigate') return;
        commands.push(event);
        if (answer === null) return;
        socket.send(
          JSON.stringify({
            type: 'navigation.result',
            navigation: event.navigation,
            outcome: answer,
            reason: null,
          }),
        );
      });
    });
    await new Promise((resolve) => socket.addEventListener('open', resolve));
    socket.send(JSON.stringify({ type: 'session.attach', session }));
    await attached;

    const delivered = await zoomAsync(['--repo', repo, 'zoom', node, '--json']);
    const command = commands[0] ?? null;
    check(
      'zoom reaches the attached window, naming a navigation, its registration and its checkout',
      delivered.status === 0 &&
        delivered.json?.outcome === 'navigated' &&
        command?.id === node &&
        command?.form === 'plain' &&
        typeof command?.registration === 'string' &&
        command?.checkout === repo &&
        command?.navigation === delivered.json?.navigation,
      `zoom ${JSON.stringify(delivered.json)} command ${JSON.stringify(command)}`,
    );

    const newTab = await zoomAsync(['--repo', repo, 'zoom', node, '--new-tab', '--json']);
    check(
      '--new-tab crosses as the form the window branches on',
      newTab.status === 0 && commands[1]?.form === 'new-tab',
      `zoom ${JSON.stringify(newTab.json)} command ${JSON.stringify(commands[1])}`,
    );

    // The window that takes it and says nothing. Five real seconds, because
    // five seconds is what decision 4 promises.
    answer = null;
    const started = Date.now();
    const silent = await zoomAsync(['--repo', repo, 'zoom', node, '--json']);
    const waited = Date.now() - started;
    check(
      'a window that never answers is ORK_UNKNOWN_DELIVERY, exit 3, after the five-second wait',
      silent.status === 3 &&
        silent.json?.error?.code === 'ORK_UNKNOWN_DELIVERY' &&
        commands.length === 3 &&
        waited >= 4500,
      `zoom ${JSON.stringify(silent.json)} status ${silent.status} waited ${waited}ms`,
    );

    socket.close();
    spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
      encoding: 'utf8',
      env: env(),
    });
  }

  // 18. Graph format 3 and one repository's conversion, through the packaged
  //     CLI (`01M21W89QQ`).
  //
  //     The packaged half of testing gate 10's "during a later import or
  //     interrupted import of B, prove ordinary work in A continues". Two
  //     repositories on one home: A at format 3, B rolled back to format 2 the
  //     way a repository from before the cutover is. B refuses ordinary work
  //     and names the command; `ork migrate --shared-daemon` converts it; A
  //     answers reads and writes throughout, from the same packaged service.
  {
    const home = join(scratch, 'format3-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = () => ({ ...process.env, ORK_HOME: home, ORK_BUN: BUN });
    const cli = (args) => {
      const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
        encoding: 'utf8',
        env: env(),
      });
      let json = null;
      try {
        json = JSON.parse(res.stdout ?? '');
      } catch {
        /* the caller reports what it got */
      }
      return { ...res, json };
    };
    const makeRepo = (name) => {
      const repo = join(realpathSync(scratch), name);
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      return { repo, init: cli(['--repo', repo, 'init', '--json']) };
    };

    const a = makeRepo('fmt3-a');
    const b = makeRepo('fmt3-b');
    check(
      'a fresh init through the packaged CLI writes graph format 3',
      a.init.status === 0 &&
        JSON.parse(readFileSync(join(a.init.json?.dataDir ?? '/nonexistent', 'manifest.json'), 'utf8'))
          .format === 3,
      `init ${JSON.stringify(a.init.json)} ${a.init.stderr ?? ''}`,
    );

    const nodeA = cli(['--repo', a.repo, 'create', 'feature', 'Alpha slice', '--json']).json?.id;
    const nodeB = cli(['--repo', b.repo, 'create', 'feature', 'Beta slice', '--json']).json?.id;
    const claimed = cli(['--repo', b.repo, 'claim', nodeB, '--owner', 'an-old-worker', '--json']);

    // Roll B back to what a repository from before the cutover looks like: the
    // format-2 stamp, and the layout document that held the window's
    // arrangement before it became machine-local state. The service is stopped
    // first so nothing is holding a store on it while the branch changes.
    spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
      encoding: 'utf8',
      env: env(),
    });
    const dataB = b.init.json?.dataDir;
    mkdirSync(join(dataB, 'layout'), { recursive: true });
    writeFileSync(
      join(dataB, 'layout', 'main.json'),
      JSON.stringify({ view: { mode: 'nested' }, rail: { mode: 'collapsed' } }, null, 2) + '\n',
    );
    writeFileSync(join(dataB, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
    execFileSync('git', ['-C', dataB, 'add', '-A']);
    execFileSync('git', ['-C', dataB, 'commit', '--quiet', '-m', 'chore: before the cutover']);

    const refused = cli(['--repo', b.repo, 'ls', '--json']);
    check(
      'a format-2 repository refuses ordinary work and names the migration command',
      refused.status === 1 &&
        refused.json?.error?.code === 'ORK_MIGRATE_REQUIRED' &&
        String(refused.json?.error?.message ?? '').includes('ork migrate --shared-daemon'),
      `refusal ${JSON.stringify(refused.json)} ${refused.stderr ?? ''}`,
    );

    // A is unaffected: the same packaged service, a different repository.
    const readA = cli(['--repo', a.repo, 'ls', '--json']);
    const wroteA = cli(['--repo', a.repo, 'create', 'feature', 'Written while B was fenced', '--json']);
    check(
      'the other repository on that service reads and writes throughout',
      readA.status === 0 && wroteA.status === 0 && typeof wroteA.json?.id === 'string',
      `A read ${readA.status}, A write ${JSON.stringify(wroteA.json)}`,
    );

    const converted = cli(['--repo', b.repo, 'migrate', '--shared-daemon', '--json']);
    check(
      'ork migrate --shared-daemon converts it in one commit and clears the legacy claim',
      converted.status === 0 &&
        converted.json?.format?.to === 3 &&
        converted.json?.claimsCleared === 1 &&
        typeof converted.json?.commit === 'string',
      `migrate ${JSON.stringify(converted.json)} ${converted.stderr ?? ''}`,
    );
    check(
      'the fence is gone, the stamp is 3, and the layout preferences document with it',
      !existsSync(join(realpathSync(b.repo), '.git', 'ork', 'migration.json')) &&
        JSON.parse(readFileSync(join(dataB, 'manifest.json'), 'utf8')).format === 3 &&
        !existsSync(join(dataB, 'layout', 'main.json')),
      `after ${JSON.stringify(converted.json)}`,
    );

    const listedB = cli(['--repo', b.repo, 'ls', '--all', '--json']);
    const ticket = (listedB.json?.nodes ?? []).find((node) => node.id === nodeB);
    check(
      'the converted repository serves, with the ticket intact and unclaimed',
      claimed.status === 0 &&
        listedB.status === 0 &&
        ticket?.title === 'Beta slice' &&
        ticket?.claimed !== 'an-old-worker',
      `claim ${claimed.status}, listed ${JSON.stringify(ticket)}`,
    );

    // And A is still there afterwards, with both of its nodes.
    const afterA = cli(['--repo', a.repo, 'ls', '--all', '--json']);
    check(
      'the repository that was never converted is untouched by the conversion',
      afterA.status === 0 &&
        (afterA.json?.nodes ?? []).some((node) => node.id === nodeA) &&
        (afterA.json?.nodes ?? []).length === 2,
      `A ${JSON.stringify((afterA.json?.nodes ?? []).map((node) => node.title))}`,
    );

    spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
      encoding: 'utf8',
      env: env(),
    });
  }

  // 19. The whole-home initial cutover, through the packaged CLI
  //     (`01M21W8A89`).
  //
  //     A home of its own holding two legacy repositories, each at format 2
  //     with its own `layout/main.json`, and the chassis's own
  //     `recent-repos.json` naming both plus one path that is no longer there.
  //     One `ork migrate --shared-daemon --initial` converts both, imports the
  //     recents, seeds the shared pane settings **once** from the most
  //     recently opened of them, and the unresolved path becomes a legacy
  //     recent rather than a registration. Then the proof the ticket asks for:
  //     the same command a second time is refused, and a later import of a
  //     third repository leaves the seeded arrangement exactly as it was.
  {
    const home = join(scratch, 'cutover-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = () => ({ ...process.env, ORK_HOME: home, ORK_BUN: BUN });
    const cli = (args) => {
      const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
        encoding: 'utf8',
        env: env(),
      });
      let json = null;
      try {
        json = JSON.parse(res.stdout ?? '');
      } catch {
        /* the caller reports what it got */
      }
      return { ...res, json };
    };
    const stop = () =>
      spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
        encoding: 'utf8',
        env: env(),
      });

    /** A repository as the previous build left it: format 2, a claim, a layout. */
    const legacyRepo = (name, layout) => {
      const repo = join(realpathSync(scratch), name);
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const init = cli(['--repo', repo, 'init', '--json']);
      const dataDir = init.json?.dataDir;
      const node = cli(['--repo', repo, 'create', 'feature', `${name} slice`, '--json']).json?.id;
      cli(['--repo', repo, 'claim', node, '--owner', 'an-old-worker', '--json']);
      stop();
      mkdirSync(join(dataDir, 'layout'), { recursive: true });
      writeFileSync(join(dataDir, 'layout', 'main.json'), JSON.stringify(layout, null, 2) + '\n');
      writeFileSync(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
      execFileSync('git', ['-C', dataDir, 'add', '-A']);
      execFileSync('git', ['-C', dataDir, 'commit', '--quiet', '-m', 'chore: before the cutover']);
      return { repo, dataDir, node };
    };

    // Alpha is the most recently opened, so alpha's arrangement is the one the
    // window comes up with — beta's 999px panel must not be.
    const alpha = legacyRepo('cut-alpha', {
      split: { width: 512 },
      terminal: { width: 700 },
      rail: { mode: 'collapsed' },
      activity: { open: true },
      view: { mode: 'tree', direction: 'DOWN' },
    });
    const beta = legacyRepo('cut-beta', { split: { width: 999 } });
    const vanished = join(realpathSync(scratch), 'cut-gone');

    const recents = join(scratch, 'recent-repos.json');
    writeFileSync(
      recents,
      JSON.stringify(
        {
          version: 1,
          repos: [
            { path: alpha.repo, name: 'cut-alpha', lastOpened: '2026-09-05T12:00:00.000Z' },
            { path: beta.repo, name: 'cut-beta', lastOpened: '2026-09-02T12:00:00.000Z' },
            { path: vanished, name: 'cut-gone', lastOpened: '2026-09-01T12:00:00.000Z' },
          ],
        },
        null,
        2,
      ) + '\n',
    );

    const cutover = cli([
      'migrate',
      '--shared-daemon',
      '--initial',
      '--recents',
      recents,
      '--json',
    ]);
    check(
      'the packaged cutover converts every declared available repository',
      cutover.status === 0 &&
        cutover.json?.state === 'ready' &&
        (cutover.json?.converted ?? []).filter((entry) => typeof entry.commit === 'string')
          .length === 2 &&
        (cutover.json?.converted ?? []).every((entry) => entry.claimsCleared === 1),
      `cutover ${JSON.stringify(cutover.json)} ${cutover.stderr ?? ''}`,
    );
    check(
      'both branches are stamped format 3 and neither carries a fence',
      JSON.parse(readFileSync(join(alpha.dataDir, 'manifest.json'), 'utf8')).format === 3 &&
        JSON.parse(readFileSync(join(beta.dataDir, 'manifest.json'), 'utf8')).format === 3 &&
        !existsSync(join(realpathSync(alpha.repo), '.git', 'ork', 'migration.json')) &&
        !existsSync(join(realpathSync(beta.repo), '.git', 'ork', 'migration.json')),
      `stamps ${JSON.stringify(cutover.json?.converted)}`,
    );
    check(
      'the shared pane settings are seeded from the most recently opened repository',
      cutover.json?.seed?.source === join(realpathSync(alpha.repo), '.git') &&
        cutover.json?.seed?.preferences?.panelWidth === 512 &&
        cutover.json?.seed?.preferences?.terminalWidth === 700 &&
        cutover.json?.seed?.preferences?.railMode === 'collapsed' &&
        cutover.json?.seed?.preferences?.activityOpen === true,
      `seed ${JSON.stringify(cutover.json?.seed)}`,
    );
    check(
      'the recent that resolves to nothing is a legacy record, not a registration',
      cutover.json?.published?.registrations === 2 &&
        cutover.json?.published?.views === 2 &&
        cutover.json?.published?.legacyRecents === 1 &&
        (cutover.json?.repositories ?? []).find((entry) => entry.declared === vanished)
          ?.available === false,
      `published ${JSON.stringify(cutover.json?.published)}`,
    );
    check(
      'the ready report tells active agents to reclaim and retether with the new CLI',
      (cutover.json?.agentInstructions ?? []).join(' ').includes('claim token') &&
        (cutover.json?.agentInstructions ?? []).join(' ').includes('tether again') &&
        (cutover.json?.agentInstructions ?? []).join(' ').includes('ORK_SOCKET'),
      `instructions ${JSON.stringify(cutover.json?.agentInstructions)}`,
    );

    // The seed happens once. A second initial batch is refused before anything
    // is fenced, and a *later* import of a repository this home has not seen
    // converts it while leaving the window arrangement exactly as it was.
    const again = cli([
      'migrate',
      '--shared-daemon',
      '--initial',
      '--recents',
      recents,
      '--json',
    ]);
    check(
      'a second initial cutover of the same home is refused: the seed happens once',
      again.status === 1 &&
        String(again.json?.error?.message ?? '').includes('seed happens once'),
      `again ${JSON.stringify(again.json)} ${again.stderr ?? ''}`,
    );

    const gamma = legacyRepo('cut-gamma', { split: { width: 111 } });
    const later = cli(['--repo', gamma.repo, 'migrate', '--shared-daemon', '--json']);
    stop();
    // Read the seeded arrangement out of local state directly: there is no
    // operation that hands the whole application state to a CLI, and the point
    // of the check is that the row the cutover wrote has not moved.
    const { Database } = await import('bun:sqlite');
    const db = new Database(join(home, 'state.sqlite3'), { readonly: true });
    let arrangement = null;
    try {
      arrangement = db
        .query('select preferences, global_seed_completed from application_state')
        .get();
    } finally {
      db.close();
    }
    check(
      'a later import converts its repository and reseeds nothing',
      later.status === 0 &&
        later.json?.format?.to === 3 &&
        JSON.parse(readFileSync(join(gamma.dataDir, 'manifest.json'), 'utf8')).format === 3 &&
        arrangement?.global_seed_completed === 1 &&
        JSON.parse(arrangement?.preferences ?? '{}').panelWidth === 512,
      `later ${JSON.stringify(later.json)} arrangement ${JSON.stringify(arrangement)}`,
    );
  }

  // 20. Migration status, resume and explicit recovery, through the packaged
  //     CLI, on a home whose local-state database has been corrupted
  //     (`01M21W8AJ4`).
  //
  //     The state these commands exist for is the one where nothing else
  //     works: a cutover stopped between checkpoints, so the home is in
  //     whole-home maintenance and refuses every ordinary request, and then
  //     `state.sqlite3` will not open, so there is no service to refuse them
  //     with. Status answers from the retained manifest throughout. Resume
  //     answers too — and refuses, because the owner it would run inside
  //     cannot start — and finishes the job once the database is back.
  {
    const home = join(scratch, 'recovery-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = () => ({ ...process.env, ORK_HOME: home, ORK_BUN: BUN });
    const cli = (args) => {
      const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
        encoding: 'utf8',
        env: env(),
      });
      let json = null;
      try {
        json = JSON.parse(res.stdout ?? '');
      } catch {
        /* the caller reports what it got */
      }
      return { ...res, json };
    };
    const stop = () =>
      spawnSync(BUN, [join(resources, 'cli/ork.mjs'), 'daemon', 'stop', '--json'], {
        encoding: 'utf8',
        env: env(),
      });

    const legacyRepo = (name, width) => {
      const repo = join(realpathSync(scratch), name);
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
      const dataDir = cli(['--repo', repo, 'init', '--json']).json?.dataDir;
      const node = cli(['--repo', repo, 'create', 'feature', `${name} slice`, '--json']).json?.id;
      cli(['--repo', repo, 'claim', node, '--owner', 'an-old-worker', '--json']);
      stop();
      mkdirSync(join(dataDir, 'layout'), { recursive: true });
      writeFileSync(
        join(dataDir, 'layout', 'main.json'),
        JSON.stringify({ split: { width } }, null, 2) + '\n',
      );
      writeFileSync(join(dataDir, 'manifest.json'), JSON.stringify({ format: 2 }) + '\n');
      execFileSync('git', ['-C', dataDir, 'add', '-A']);
      execFileSync('git', ['-C', dataDir, 'commit', '--quiet', '-m', 'chore: before the cutover']);
      return { repo, dataDir, node };
    };

    const delta = legacyRepo('rec-delta', 640);
    const epsilon = legacyRepo('rec-epsilon', 100);
    const recents = join(scratch, 'recovery-recents.json');
    writeFileSync(
      recents,
      JSON.stringify(
        {
          version: 1,
          repos: [
            { path: delta.repo, name: 'rec-delta', lastOpened: '2026-09-05T12:00:00.000Z' },
            { path: epsilon.repo, name: 'rec-epsilon', lastOpened: '2026-09-01T12:00:00.000Z' },
          ],
        },
        null,
        2,
      ) + '\n',
    );

    // Epsilon's worktree is dirty, so the cutover stages both, converts delta
    // and stops. The home stays in maintenance.
    writeFileSync(join(epsilon.dataDir, 'nodes', 'a-stray-file.md'), 'somebody was editing\n');
    const stopped = cli(['migrate', '--shared-daemon', '--initial', '--recents', recents, '--json']);
    const refused = cli(['ls', '--json']);
    check(
      'a packaged cutover that stops leaves the home in maintenance, naming the resume command',
      stopped.status === 1 &&
        refused.status === 1 &&
        String(refused.json?.error?.code ?? '') === 'ORK_SERVICE_MAINTENANCE' &&
        String(refused.json?.error?.message ?? '').includes('ork migrate resume'),
      `stopped ${JSON.stringify(stopped.json)} refused ${JSON.stringify(refused.json)}`,
    );

    const listed = cli(['migrate', 'status', '--json']);
    const cutoverRecord = (listed.json?.migrations ?? []).find((entry) => entry.kind === 'cutover');
    check(
      'migration status answers while the home admits nothing, and names the unfinished cutover',
      listed.status === 0 && cutoverRecord !== undefined && cutoverRecord.finished === false,
      `listed ${JSON.stringify(listed.json)} ${listed.stderr ?? ''}`,
    );

    // The database is corrupted and no service can start. The manifest is what
    // is left, and it is enough to answer both questions.
    stop();
    const db = join(home, 'state.sqlite3');
    const good = join(scratch, 'recovery-state.good');
    copyFileSync(db, good);
    rmSync(`${db}-wal`, { force: true });
    rmSync(`${db}-shm`, { force: true });
    writeFileSync(db, 'this is not a database\n');
    rmSync(join(epsilon.dataDir, 'nodes', 'a-stray-file.md'), { force: true });

    const blind = cli(['migrate', 'status', cutoverRecord?.id ?? 'none', '--json']);
    check(
      'status answers with state.sqlite3 corrupt and no service running',
      blind.status === 0 &&
        blind.json?.verdict === 'resumable' &&
        readFileSync(db, 'utf8') === 'this is not a database\n',
      `blind ${JSON.stringify(blind.json)} ${blind.stderr ?? ''}`,
    );

    const blocked = cli(['migrate', 'resume', cutoverRecord?.id ?? 'none', '--json']);
    check(
      'resume answers, refuses, and changes nothing while the database will not open',
      blocked.status === 1 &&
        String(blocked.json?.error?.message ?? '').includes('nothing was attempted') &&
        readFileSync(db, 'utf8') === 'this is not a database\n',
      `blocked ${JSON.stringify(blocked.json)} ${blocked.stderr ?? ''}`,
    );

    // The database back, the resume finishes the batch it left staged.
    copyFileSync(good, db);
    const resumed = cli(['migrate', 'resume', cutoverRecord?.id ?? 'none', '--json']);
    check(
      'the resume publishes the imports the stopped run staged',
      resumed.status === 0 &&
        resumed.json?.state === 'ready' &&
        JSON.parse(readFileSync(join(epsilon.dataDir, 'manifest.json'), 'utf8')).format === 3,
      `resumed ${JSON.stringify(resumed.json)} ${resumed.stderr ?? ''}`,
    );

    const headBefore = execFileSync('git', ['-C', delta.dataDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    const staged = cli(['migrate', 'recover', cutoverRecord?.id ?? 'none', '--json']);
    const headAfter = execFileSync('git', ['-C', delta.dataDir, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    check(
      'explicit recovery stages the retained backups elsewhere and changes nothing live',
      staged.status === 0 &&
        String(staged.json?.dir ?? '').startsWith(join(realpathSync(home), 'recovery')) &&
        (staged.json?.repositories ?? []).length > 0 &&
        (staged.json?.repositories ?? []).every((entry) => existsSync(entry.clone)) &&
        headAfter === headBefore,
      `staged ${JSON.stringify(staged.json)} ${staged.stderr ?? ''}`,
    );

    const swept = cli(['migrate', 'prune', '--keep', '0', '--json']);
    check(
      'prune asked to take everything still leaves the last recovery set standing',
      swept.status === 0 &&
        (swept.json?.kept ?? []).length > 0 &&
        (swept.json?.kept ?? []).some((entry) => existsSync(entry.dir)),
      `swept ${JSON.stringify(swept.json)} ${swept.stderr ?? ''}`,
    );
    stop();
  }

  // 21. The release rehearsal: testing gate 12, run as one journey rather
  //     than as facets scattered through the scenarios above.
  //
  //     "Packaged CLI, daemon, native host, and UI must share exact build IDs
  //     and pass cold start, two-repository edit, reopen, stop, and upgrade
  //     smoke scenarios on the target desktop platform with Bun 1.4.2 or
  //     later. A missing or older Bun produces the pre-import install
  //     guidance." Each of those five words names a scenario, and they are run
  //     here in that order, on one home, because the gate is about the
  //     sequence: a reopen only means something after a stop, and an upgrade
  //     only means something after a repository has state in it worth keeping.
  //
  //     The pieces each of these leans on are proved in isolation above —
  //     election in 14, credentials in 15, the mismatch verdict in 7. What is
  //     new here is that they are one continuous packaged run, and that the
  //     native host is included in the build-identity check: it is the one
  //     artifact of a build that carries no manifest to read, and its identity
  //     is where it sits, one directory down from the `ork-build.json` its
  //     caller resolved it through.
  {
    const home = join(scratch, 'release-home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const env = (extra = {}) => ({ ...process.env, ORK_HOME: home, ORK_BUN: BUN, ...extra });
    const cli = (args, extra = {}) => {
      const res = spawnSync(BUN, [join(resources, 'cli/ork.mjs'), ...args], {
        encoding: 'utf8',
        env: env(extra),
        cwd: scratch,
      });
      let json = null;
      try {
        json = JSON.parse(res.stdout ?? '');
      } catch {
        /* the caller reports what it got */
      }
      return { ...res, json };
    };

    // ── one build, four artifacts ────────────────────────────────────────
    const manifest = JSON.parse(readFileSync(join(resources, 'ork-build.json'), 'utf8'));
    const host = join(resources, 'host/ork-service-host');
    check(
      'the artifact set is one manifest and four artifacts beside it',
      existsSync(join(resources, 'ork-build.json')) &&
        existsSync(join(resources, 'cli/ork.mjs')) &&
        existsSync(join(resources, 'daemon/main.mjs')) &&
        existsSync(host) &&
        (statSync(host).mode & 0o111) !== 0,
      `resources ${readdirSync(resources).join(', ')}`,
    );
    check(
      'the native host is inside the set its caller resolves through the manifest',
      realpathSync(dirname(dirname(host))) === realpathSync(resources),
      `${host} is not one directory down from ${resources}`,
    );
    // The UI's share of the identity is this same document: the chassis reads
    // `resources/ork-build.json` for the build it is running, and the vite
    // build substitutes the repo-root copy the bundler wrote at the same
    // moment. Two files, one write (`scripts/bundle-resources.mjs`).
    check(
      "the chassis's manifest and the frontend's are the same document",
      readFileSync(join(resources, 'ork-build.json'), 'utf8') ===
        readFileSync(join(root, 'ork-build.json'), 'utf8'),
      'resources/ork-build.json and ork-build.json differ',
    );

    // ── cold start ───────────────────────────────────────────────────────
    const repoA = join(realpathSync(scratch), 'rel-alpha');
    const repoB = join(realpathSync(scratch), 'rel-beta');
    for (const repo of [repoA, repoB]) {
      execFileSync('git', ['init', '--quiet', repo]);
      execFileSync('git', ['-C', repo, 'config', 'user.email', 't@t']);
      execFileSync('git', ['-C', repo, 'config', 'user.name', 't']);
      execFileSync('git', ['-C', repo, 'commit', '--quiet', '--allow-empty', '-m', 'init']);
    }
    const cold = cli(['--repo', repoA, 'init', '--json']);
    const health = cli(['daemon', 'status', '--json']);
    check(
      'cold start: the first command on an empty home elects a service and initializes a repo',
      cold.status === 0 && health.status === 0 && health.json?.health?.state === 'ready',
      `init ${cold.status} ${cold.stderr ?? ''}; status ${JSON.stringify(health.json).slice(0, 300)}`,
    );
    check(
      'and the CLI, the daemon and the host it elected all name the build the manifest names',
      health.json?.health?.build === manifest.id &&
        cli(['version', '--json']).json?.cli?.build === manifest.id,
      `daemon ${JSON.stringify(health.json?.health?.build)} manifest ${manifest.id}`,
    );

    // ── two-repository edit ──────────────────────────────────────────────
    cli(['--repo', repoB, 'init', '--json']);
    const madeA = cli(['--repo', repoA, 'create', 'feature', 'alpha slice', '--json']);
    const madeB = cli(['--repo', repoB, 'create', 'feature', 'beta slice', '--json']);
    const readA = cli(['--repo', repoA, 'ls', '--all', '--json']);
    const readB = cli(['--repo', repoB, 'ls', '--all', '--json']);
    check(
      'two-repository edit: one service, two repositories, and each write lands in its own graph',
      madeA.status === 0 &&
        madeB.status === 0 &&
        (readA.json?.nodes ?? []).map((node) => node.title).join() === 'alpha slice' &&
        (readB.json?.nodes ?? []).map((node) => node.title).join() === 'beta slice',
      `A ${JSON.stringify((readA.json?.nodes ?? []).map((n) => n.title))} B ${JSON.stringify((readB.json?.nodes ?? []).map((n) => n.title))}`,
    );

    // ── stop ─────────────────────────────────────────────────────────────
    const stopped = cli(['daemon', 'stop', '--json']);
    const afterStop = cli(['daemon', 'status', '--json']);
    // The marker is read off the disk rather than out of the reply: "never
    // report a successful intentional stop without its durable marker", and
    // the file is where an already-open UI reads it from too.
    let marker = null;
    try {
      marker = JSON.parse(readFileSync(join(home, 'service.json'), 'utf8')).stop ?? null;
    } catch {
      /* reported by the check */
    }
    check(
      'stop: the service drains what it accepted, exits, and records the intentional stop',
      stopped.status === 0 &&
        stopped.json?.stopped === true &&
        (stopped.json?.pending?.operations ?? 1) === 0 &&
        afterStop.json?.state === 'stopped' &&
        (marker?.sequence ?? 0) >= 1 &&
        marker?.kind === 'graceful',
      `stop ${JSON.stringify(stopped.json)} marker ${JSON.stringify(marker)} state ${afterStop.json?.state}`,
    );

    // ── reopen ───────────────────────────────────────────────────────────
    const reopened = cli(['--repo', repoA, 'ls', '--all', '--json']);
    const reopenedB = cli(['--repo', repoB, 'ls', '--all', '--json']);
    const health2 = cli(['daemon', 'status', '--json']);
    check(
      'reopen: a fresh command starts a new epoch and both graphs come back unchanged',
      reopened.status === 0 &&
        (reopened.json?.nodes ?? []).map((node) => node.title).join() === 'alpha slice' &&
        (reopenedB.json?.nodes ?? []).map((node) => node.title).join() === 'beta slice' &&
        health2.json?.health?.epoch !== health.json?.health?.epoch,
      `epoch ${health2.json?.health?.epoch} was ${health.json?.health?.epoch}`,
    );

    // ── upgrade ──────────────────────────────────────────────────────────
    //
    // A client of another build, against the running one. The artifact is a
    // real second build — the CLI bundle with a different manifest
    // substituted into it — because the refusal is about two artifacts that
    // genuinely disagree, not about a flag.
    //
    // A whole artifact set, not one file: a CLI whose manifest names a build
    // that ships no host cannot elect anything, and half the upgrade is that
    // the new build *does* come up. So the set is copied, its manifest
    // rewritten, and the same ID substituted into the two bundles that carry
    // it as a literal — which is what `bundle-resources` does at the end of a
    // build, by hand.
    const otherDir = join(scratch, 'release-other');
    cpSync(resources, otherDir, { recursive: true });
    const otherManifest = { ...manifest, id: 'ffffffff-0000-4000-8000-ffffffffffff' };
    writeFileSync(join(otherDir, 'ork-build.json'), JSON.stringify(otherManifest, null, 2) + '\n');
    for (const bundle of ['cli/ork.mjs', 'daemon/main.mjs']) {
      const at = join(otherDir, bundle);
      writeFileSync(at, readFileSync(at, 'utf8').split(manifest.id).join(otherManifest.id));
    }
    const otherCli = join(otherDir, 'cli/ork.mjs');
    const stale = spawnSync(BUN, [otherCli, '--repo', repoA, 'ls', '--json'], {
      encoding: 'utf8',
      env: env(),
      cwd: scratch,
    });
    let staleJson = null;
    try {
      staleJson = JSON.parse(stale.stdout ?? '');
    } catch {
      /* reported below */
    }
    check(
      'upgrade: a client of another build is refused by the running service, with both IDs',
      stale.status !== 0 &&
        staleJson?.error?.code === 'ORK_BUILD_MISMATCH' &&
        JSON.stringify(staleJson).includes(manifest.id) &&
        JSON.stringify(staleJson).includes(otherManifest.id),
      `exit ${stale.status} ${JSON.stringify(staleJson ?? (stale.stdout ?? '').slice(0, 300))}`,
    );
    check(
      'and it says what to do: stop, wait for the drain, start from the intended installation',
      /stop/i.test(JSON.stringify(staleJson)) && /start/i.test(JSON.stringify(staleJson)),
      JSON.stringify(staleJson?.error?.message ?? '').slice(0, 300),
    );
    // The upgrade itself: drain the old owner, then the new build serves the
    // same home and the same graphs.
    const drained = cli(['daemon', 'stop', '--json']);
    const upgraded = spawnSync(BUN, [otherCli, '--repo', repoA, 'ls', '--all', '--json'], {
      encoding: 'utf8',
      env: env(),
      cwd: scratch,
    });
    let upgradedJson = null;
    try {
      upgradedJson = JSON.parse(upgraded.stdout ?? '');
    } catch {
      /* reported below */
    }
    check(
      'and after the drain the other build elects its own service and reads the same graph',
      drained.status === 0 &&
        upgraded.status === 0 &&
        (upgradedJson?.nodes ?? []).map((node) => node.title).join() === 'alpha slice',
      `drain ${drained.status}; other ${upgraded.status} ${JSON.stringify((upgraded.stdout ?? '').slice(0, 300))}`,
    );
    spawnSync(BUN, [otherCli, 'daemon', 'stop', '--json'], { encoding: 'utf8', env: env() });

    // ── a missing Bun, from the Dock as well as from the shim ────────────
    //
    // Scenario 9 proves the shim's half. This is the other launch a user has:
    // double-clicking the app, which never touches the shim at all. The
    // chassis carries its own copy of the guidance for exactly that case, and
    // the two must say the same thing — one prerequisite, one message.
    const launchRs = readFileSync(join(root, 'app/src-tauri/src/launch.rs'), 'utf8');
    const dockGuidance = launchRs.match(/pub fn no_bun_message[\s\S]*?\n}/)?.[0] ?? '';
    const minBun = launchRs.match(/pub const MIN_BUN: &str = "([^"]+)"/)?.[1] ?? null;
    const shimRs = readFileSync(join(root, 'app/src-tauri/src/home.rs'), 'utf8');
    check(
      'a Dock launch with no Bun has guidance of its own, naming the version and where to get it',
      minBun === '1.4.2' &&
        /\{MIN_BUN\}/.test(dockGuidance) &&
        /bun\.(sh|com)/.test(dockGuidance) &&
        /probed/.test(dockGuidance),
      `MIN_BUN ${minBun}; no_bun_message: ${dockGuidance.slice(0, 300)}`,
    );
    check(
      'and the shim says the same thing, so one prerequisite has one message',
      /1\.4\.2/.test(shimRs) && /bun\.(sh|com)/.test(shimRs),
      'the shim in home.rs names no Bun version or install location',
    );
  }
} finally {
  // Every service this run elected lives under scratch, and any it did not
  // stop itself would outlive the script and keep running against a home
  // that is about to vanish — nine of them were found idling once. Read each
  // home's diagnostics for its PID and end it before the directory goes.
  const strays = [];
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  // Recursive, because a home is wherever a scenario put one: the long-path
  // scenario nests two directories deep on purpose, and a sweep that only
  // looked one level down left six services idling on a machine after a run.
  for (const entry of readdirSync(scratch, { withFileTypes: true, recursive: true })) {
    if (entry.name !== 'service.json' || !entry.isFile()) continue;
    let pid = null;
    try {
      pid = JSON.parse(readFileSync(join(entry.parentPath, entry.name), 'utf8')).pid;
    } catch {
      continue;
    }
    if (typeof pid === 'number' && pid > 0) strays.push(pid);
  }
  // SIGTERM asks for a graceful exit, which a service holding a blocked git
  // child under the supervised runner will not finish; these homes are about
  // to be deleted, so after a short grace anything still standing is killed.
  for (const pid of strays) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
  if (strays.length > 0) {
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && strays.some((pid) => alive(pid))) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    for (const pid of strays) {
      if (!alive(pid)) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        /* already gone */
      }
    }
  }
  rmSync(scratch, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
