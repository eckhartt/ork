#!/usr/bin/env node
/**
 * Smoke the bundled artifacts: build them, then run each one the way the
 * chassis (or a user) would and check the contracts landed in PR #41 —
 * exactly one stdout JSON line from the daemon entries, a usage line from
 * the CLI. Exits non-zero on the first failure, so CI can gate on it.
 *
 * Run from anywhere: npm run smoke:resources
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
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
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

process.exit(failures === 0 ? 0 : 1);
