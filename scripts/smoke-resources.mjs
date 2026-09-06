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
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
