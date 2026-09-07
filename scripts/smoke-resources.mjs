#!/usr/bin/env node
/**
 * Smoke the bundled artifacts: build them, then run each one the way the
 * chassis (or a user) would and check the contracts landed in PR #41 —
 * exactly one stdout JSON line from the daemon entries, a usage line from the
 * CLI on system Node and again straight off its shebang, which is how the
 * installed `ork` on a user's PATH reaches it. Exits non-zero on failure, so
 * CI can gate on it.
 *
 * Run from anywhere: npm run smoke:resources
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const resources = join(root, 'app/src-tauri/resources');

execFileSync(process.execPath, [join(root, 'scripts/bundle-resources.mjs')], {
  cwd: root,
  stdio: 'inherit',
});

let failures = 0;
const check = (name, ok, detail) => {
  console.log(`${ok ? 'ok' : 'FAIL'} - ${name}${ok ? '' : `: ${detail}`}`);
  if (!ok) failures += 1;
};

/** Run a bundle on system Node, capturing what the chassis would parse. */
const run = (script, ...args) =>
  spawnSync(process.execPath, [join(resources, script), ...args], { encoding: 'utf8' });

// tmpdir(), not the repo: short paths (unix-socket sun_path budget) and no
// chance of an ork entry ever seeing a real repository.
const scratch = mkdtempSync(join(tmpdir(), 'ork-smoke-'));
try {
  // 1. Daemon on a directory that is not a git repo: one JSON line naming
  //    ORK_NO_REPO on stdout, exit 1.
  {
    const res = run('daemon/main.mjs', '--repo', scratch, '--no-ui');
    const lines = res.stdout.split('\n').filter(Boolean);
    const hello = lines.length === 1 ? JSON.parse(lines[0]) : {};
    check(
      'daemon main.mjs refuses a non-repo with ORK_NO_REPO',
      res.status === 1 && lines.length === 1 && hello.error?.code === 'ORK_NO_REPO',
      `exit ${res.status}, stdout ${JSON.stringify(res.stdout)}`,
    );
  }

  // 2. Init on a fresh repo: {"ork":"init","ok":true}, exit 0.
  {
    const repo = join(scratch, 'repo');
    execFileSync('git', ['init', '--quiet', repo]);
    const res = run('daemon/init.mjs', '--repo', repo);
    const lines = res.stdout.split('\n').filter(Boolean);
    const report = lines.length === 1 ? JSON.parse(lines[0]) : {};
    check(
      'init.mjs initializes a fresh repo',
      res.status === 0 && report.ork === 'init' && report.ok === true,
      `exit ${res.status}, stdout ${JSON.stringify(res.stdout)}`,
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
      process.execPath,
      [join(resources, 'cli/ork.mjs'), 'write-skill', '--print', 'diagram-design'],
      { encoding: 'utf8', cwd: scratch },
    );
    check(
      'ork.mjs finds its vendored diagram-design skill',
      res.status === 0 && res.stdout.includes('name: diagram-design'),
      `exit ${res.status}, stderr ${JSON.stringify((res.stderr ?? '').slice(0, 300))}`,
    );
  }
  // 6. The build stamp. `bundle-resources` injects ORK_BUILD through esbuild
  //    define, and the whole handshake rests on it: a bundle that shipped the
  //    `dev` fallback names no build, so a stale daemon could not be told from
  //    a current one. Checked on the daemon bundle by inspection (it will not
  //    print a stamp without binding a socket) and on the CLI by running it.
  {
    const stamped = /['"][^'"\s]+@\d{4}-\d{2}-\d{2}T[\d:]+Z['"]/;
    const daemonSrc = readFileSync(join(resources, 'daemon/main.mjs'), 'utf8');
    check(
      'daemon/main.mjs carries an injected ORK_BUILD',
      stamped.test(daemonSrc),
      'no <sha>@<ISO time> literal in the bundle — esbuild define did not land',
    );
    // cwd is the scratch non-repo: `ork version` must work with no daemon and
    // no store, which is the situation it exists for.
    const res = spawnSync(process.execPath, [join(resources, 'cli/ork.mjs'), 'version', '--json'], {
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
      'ork.mjs reports its own build and no daemon outside a repo',
      res.status === 0 && typeof report.cli?.build === 'string' && report.cli.build !== 'dev',
      `exit ${res.status}, stdout ${JSON.stringify((res.stdout ?? '').slice(0, 300))}`,
    );
    check(
      'the CLI and daemon bundles carry the same build',
      typeof report.cli?.build === 'string' && daemonSrc.includes(report.cli.build),
      `cli build ${JSON.stringify(report.cli?.build)} not found in the daemon bundle`,
    );
  }
  // 7. The stamp as a file. The chassis reads it to know which build it is
  //    running, and copies it into ~/.ork/versions/<build>/ with the artifacts,
  //    where `ork version` reads it back. A bundle without it installs into a
  //    version directory nothing can name.
  {
    let stamp = null;
    try {
      stamp = readFileSync(join(resources, 'BUILD'), 'utf8').trim();
    } catch {
      /* reported by the check below */
    }
    const res = spawnSync(process.execPath, [join(resources, 'cli/ork.mjs'), 'version', '--json'], {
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
      'the bundle carries a BUILD file naming the same build as its artifacts',
      typeof stamp === 'string' && stamp !== '' && stamp === report.cli?.build,
      `BUILD ${JSON.stringify(stamp)}, cli build ${JSON.stringify(report.cli?.build)}`,
    );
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
      const stamp = readFileSync(join(resources, 'BUILD'), 'utf8').trim();
      // The same name the chassis derives: colons are not carried into a
      // directory name (app/src-tauri/src/home.rs, safe_build).
      const version = join(home, 'versions', stamp.replace(/[^A-Za-z0-9.@_-]/g, '-'));
      mkdirSync(join(home, 'bin'), { recursive: true });
      cpSync(resources, version, { recursive: true });
      symlinkSync(join('versions', stamp.replace(/[^A-Za-z0-9.@_-]/g, '-')), join(home, 'current'));
      const installed = join(home, 'bin', 'ork');
      writeFileSync(installed, shim);
      chmodSync(installed, 0o755);
      // ORK_NODE left unset on purpose: the shim's default is plain `node`,
      // and that default is the prerequisite the whole layout rests on.
      const res = spawnSync(installed, ['--help'], {
        encoding: 'utf8',
        cwd: scratch,
        env: { ...process.env, ORK_HOME: home, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` },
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
        env: { ...process.env, ORK_HOME: home, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}` },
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
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
