/**
 * Managed Git ownership evidence (ticket `01M44WQHFB`, specification
 * `01M44SZ5ZZ` §9 and the Exclusive ownership gate, survivor ruling
 * `01M433BGE8`). Not part of `bun run test`: it records *traces* — process
 * trees, descriptor tables, `fdinfo` lock lines, holder scans, refusals and
 * timings — on the machine it runs on, with the provenance of everything it
 * ran, into one JSON file.
 *
 *     bun scripts/managed-git-evidence.ts --git /abs/git-2.42+ --runner /abs/ork-service-host --out FILE
 *
 * Run it under `strace -f -e trace=flock,openat,unlink,unlinkat,truncate,
 * ftruncate,prctl,setsid,fcntl,kill` for the syscall trace. Every home, graph
 * and process is disposable and created under a fresh temporary directory;
 * nothing outside it is touched, and every process it starts it also ends.
 * The box is printed rather than removed, so a syscall trace of this process
 * contains no unlink of anything; remove it afterwards.
 *
 * Scenarios B and E use the real Git named by `--git`. Scenarios C and D use
 * a shell test double in Git's place where the subject is process and lock
 * lifetime — a writer that blocks, a descendant that escapes with `setsid` —
 * and the report labels them so.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { newUlid } from '../packages/core/src/ids.js';
import { openManagedService, lockHeld, OrkHeldError, type ManagedService } from '../packages/core/src/supervised.js';

const arg = (name: string): string => {
  const i = process.argv.indexOf(name);
  const value = i < 0 ? undefined : process.argv[i + 1];
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
};
const GIT = arg('--git');
const RUNNER = arg('--runner');
const OUT = arg('--out');
const IDENTITY = { name: 'ork-evidence-service', email: 'service@ork.invalid' };
const box = mkdtempSync(join(tmpdir(), 'ork-managed-evidence-'));
const started: number[] = [];
const report: Record<string, unknown> = {};
const t0 = Date.now();
const at = (): number => Date.now() - t0;

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
const sh = (cmd: string, args: string[]): string => {
  const r = spawnSync(cmd, args, { encoding: 'utf8' });
  return `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
};
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const until = async (what: () => boolean, within = 15_000): Promise<boolean> => {
  const deadline = Date.now() + within;
  while (Date.now() < deadline) {
    if (what()) return true;
    await sleep(25);
  }
  return what();
};
const running = (pid: number): boolean => {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat[stat.lastIndexOf(')') + 2] !== 'Z';
  } catch {
    return false;
  }
};
const readPid = (path: string): number => Number(readFileSync(path, 'utf8').trim());

/** One process as /proc has it: tree position, and every descriptor naming a lock file. */
function snapshot(pid: number, locks: string[]): Record<string, unknown> {
  if (!running(pid)) return { pid, running: false };
  const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
  const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const fds: Record<string, unknown> = {};
  for (const fd of readdirSync(`/proc/${pid}/fd`)) {
    let target: string;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    if (!locks.includes(target)) continue;
    const info = readFileSync(`/proc/${pid}/fdinfo/${fd}`, 'utf8');
    fds[fd] = { target, ino: statSync(`/proc/${pid}/fd/${fd}`).ino, fdinfo: info.trim().split('\n') };
  }
  return {
    pid,
    comm: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
    state: rest[0],
    ppid: Number(rest[1]),
    pgid: Number(rest[2]),
    sid: Number(rest[3]),
    lockFds: fds,
  };
}

function lockFile(path: string): Record<string, unknown> {
  const s = statSync(path, { bigint: true });
  return { path, dev: String(s.dev), ino: String(s.ino), size: Number(s.size), mode: (Number(s.mode) & 0o777).toString(8), held: lockHeld(path) };
}

function newHome(name: string): string {
  const home = join(box, name);
  mkdirSync(home, { mode: 0o700 });
  return home;
}

async function open(home: string, git = GIT): Promise<ManagedService> {
  return openManagedService({ home, runner: RUNNER, git, identity: IDENTITY });
}

async function refusal(home: string, git: string): Promise<Record<string, unknown>> {
  try {
    const service = await open(home, git);
    await service.stop();
    return { refused: false };
  } catch (err) {
    return {
      refused: true,
      code: (err as { code?: string }).code,
      message: (err as Error).message,
      holders: err instanceof OrkHeldError ? err.holders : null,
    };
  }
}

/** The shell test double: `status` blocks in `wait` until SIGTERM; `ls-files` leaves a setsid escapee. */
function testDouble(name: string): { git: string; dir: string } {
  const dir = join(box, `double-${name}`);
  mkdirSync(dir);
  const block = 'sleep 3600 3>&- 4>&- & s=$!; wait';
  const git = join(dir, 'git');
  writeFileSync(
    git,
    [
      '#!/bin/sh',
      `D='${dir}'`,
      'verb=""; skip=0',
      'for a in "$@"; do if [ "$skip" = 1 ]; then skip=0; continue; fi; if [ "$a" = "-c" ]; then skip=1; continue; fi; verb="$a"; break; done',
      'case "$verb" in',
      '  --version) echo "git version 2.99.0 (ork test double)" ;;',
      '  init) for a in "$@"; do last="$a"; done; mkdir -p "$last/.git" ;;',
      '  config) : ;;',
      `  status) echo $$ > "$D/gitpid"; echo $PPID > "$D/runnerpid"; trap 'kill $s 2>/dev/null; echo done > "$D/work-done"; exit 0' TERM; ${block} ;;`,
      `  ls-files) setsid sh -c 'echo $$ > "$0/escpid"; trap "kill \\$s 2>/dev/null; exit 0" TERM; ${block}' "$D" </dev/null >/dev/null 2>&1 & while [ ! -s "$D/escpid" ]; do sleep 0.01; done; echo $PPID > "$D/runnerpid" ;;`,
      'esac',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { git, dir };
}

function op(operation = 'create') {
  return { operationId: randomUUID(), operation, actorId: 'actor-evidence', generation: 'gen-evidence', requestDigest: `sha256:${randomBytes(32).toString('hex')}` };
}

function writeLooseBlob(objects: string, content: string): string {
  const body = Buffer.from(content);
  const raw = Buffer.concat([Buffer.from(`blob ${body.length}\0`), body]);
  const id = createHash('sha1').update(raw).digest('hex');
  mkdirSync(join(objects, id.slice(0, 2)), { recursive: true });
  writeFileSync(join(objects, id.slice(0, 2), id.slice(2)), deflateSync(raw));
  return id;
}

/** Processes this user can see whose command line mentions `needle` or whose cwd is under it. */
function processesMentioning(needle: string): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const cmd = readFileSync(`/proc/${name}/cmdline`, 'utf8').split('\0').join(' ').trim();
      let cwd = '';
      try {
        cwd = readlinkSync(`/proc/${name}/cwd`);
      } catch {
        /* another user's, or gone */
      }
      if ((cmd.includes(needle) || cwd.startsWith(needle)) && Number(name) !== process.pid) {
        found.push({ pid: Number(name), cmd, cwd, ...snapshot(Number(name), []) });
      }
    } catch {
      /* gone */
    }
  }
  return found;
}

// ── A. provenance ───────────────────────────────────────────────────────
report.provenance = {
  at: new Date().toISOString(),
  uname: sh('uname', ['-srvmo']),
  os: readFileSync('/etc/os-release', 'utf8').split('\n').filter((l) => /^(PRETTY_NAME|VERSION_ID)=/.test(l)),
  bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
  pidNamespace: String(statSync('/proc/self/ns/pid').ino),
  runtime: { bun: process.versions.bun, execPath: process.execPath },
  git: { path: GIT, sha256: sha256(GIT), version: sh(GIT, ['--version']) },
  systemGit: existsSync('/usr/bin/git') ? sh('/usr/bin/git', ['--version']) : null,
  runner: { path: RUNNER, sha256: sha256(RUNNER) },
  sourceHead: sh('git', ['-C', dirname(dirname(new URL(import.meta.url).pathname)), 'rev-parse', 'HEAD']),
  sourceDirty: sh('git', ['-C', dirname(dirname(new URL(import.meta.url).pathname)), 'status', '--porcelain']),
  box,
  filesystem: sh('stat', ['-f', '-c', '%T (type %t) block=%S', box]),
  mount: sh('findmnt', ['-n', '-o', 'SOURCE,FSTYPE,OPTIONS', '-T', box]),
  yamaPtraceScope: existsSync('/proc/sys/kernel/yama/ptrace_scope') ? readFileSync('/proc/sys/kernel/yama/ptrace_scope', 'utf8').trim() : null,
};

try {
  // ── B. a disposable managed graph on real Git ─────────────────────────
  {
    const home = newHome('B-real');
    const savedPath = process.env.PATH;
    process.env.PATH = join(box, 'no-git-on-path');
    const service = await open(home);
    const graphId = newUlid();
    const graph = await service.openGraph(graphId, { create: true });
    const store = await graph.store({ create: true });
    const created = await store.serverCreateNode(newUlid(), { type: 'doc', title: 'managed evidence' }, op());
    const log = await graph.seam.git(graph.worktree, 'log', '--format=%H %an <%ae> %s');
    const locks = [lockFile(join(home, 'service.lock')), lockFile(graph.lockPath)];
    const stop = await service.stop();
    process.env.PATH = savedPath;
    report.B_realGitGraph = {
      gitVersion: service.gitVersion,
      processPathHadNoGit: true,
      outcome: created.outcome,
      revision: 'revision' in created ? created.revision : null,
      marker: 'marker' in created ? created.marker : null,
      history: log.split('\n'),
      locksWhileHeld: locks,
      locksAfterStop: [lockFile(join(home, 'service.lock')), lockFile(graph.lockPath)],
      stop,
    };
  }

  // ── C. kill matrix: service, then runner, around a blocked writer ─────
  {
    const home = newHome('C-kill');
    const { git, dir } = testDouble('kill');
    const graphId = newUlid();
    const homeLock = join(home, 'service.lock');
    const graphLock = join(home, 'graphs', graphId, 'graph.lock');
    const holder = spawn(process.execPath, [join(dirname(new URL(import.meta.url).pathname), '..', 'packages', 'core', 'test', 'fixtures', 'managed-holder.ts'), home, RUNNER, git, graphId, 'status'], { stdio: 'ignore' });
    started.push(holder.pid!);
    await until(() => existsSync(join(dir, 'gitpid')) && existsSync(join(dir, 'runnerpid')));
    const gitPid = readPid(join(dir, 'gitpid'));
    const runnerPid = readPid(join(dir, 'runnerpid'));
    started.push(gitPid, runnerPid);
    const lockPaths = [homeLock, graphLock];
    const steps: Array<Record<string, unknown>> = [];
    const step = async (name: string) =>
      steps.push({
        name,
        atMs: at(),
        processes: [holder.pid!, runnerPid, gitPid].map((pid) => snapshot(pid, lockPaths)),
        locks: lockPaths.map(lockFile),
        replacement: await refusal(home, git),
      });
    await step('1 service, runner and blocked writer alive');
    holder.kill('SIGKILL');
    await until(() => !running(holder.pid!));
    await step('2 service SIGKILLed');
    process.kill(runnerPid, 'SIGKILL');
    await until(() => !running(runnerPid));
    await step('3 runner SIGKILLed; writer re-parented');
    await sleep(1000);
    await step('4 one second later: no timeout takeover');
    process.kill(gitPid, 'SIGTERM');
    await until(() => !running(gitPid));
    await until(() => !lockHeld(homeLock) && !lockHeld(graphLock));
    await step('5 last writer exited');
    report.C_killMatrix = { gitIsTestDouble: true, pids: { service: holder.pid, runner: runnerPid, git: gitPid }, workDone: existsSync(join(dir, 'work-done')), steps };
  }

  // ── D. setsid escapee: result at Git exit, lifetime to the escapee ─────
  {
    const home = newHome('D-escapee');
    const { git, dir } = testDouble('escapee');
    const service = await open(home, git);
    const graph = await service.openGraph(newUlid(), { create: true });
    const t = Date.now();
    const result = await graph.spawn({ cwd: graph.repository, args: ['ls-files', '-v', '-z'], env: {} });
    const answeredMs = Date.now() - t;
    const escapee = readPid(join(dir, 'escpid'));
    const runnerPid = readPid(join(dir, 'runnerpid'));
    started.push(escapee);
    await until(() => graph.survivors.length > 0);
    const locks = [join(home, 'service.lock'), graph.lockPath];
    const during = { live: graph.live, survivors: [...graph.survivors], escapee: snapshot(escapee, locks), runner: snapshot(runnerPid, locks), holders: graph.holders() };
    const closing = graph.close();
    await sleep(500);
    const pendingAfter500ms = !(await Promise.race([closing.then(() => true), sleep(0).then(() => false)]));
    process.kill(escapee, 'SIGTERM');
    const drained = await closing;
    // Then runner loss with an escapee alive.
    const graph2 = await service.openGraph(newUlid(), { create: true });
    rmSync(join(dir, 'escpid'));
    await graph2.spawn({ cwd: graph2.repository, args: ['ls-files', '-v', '-z'], env: {} });
    const escapee2 = readPid(join(dir, 'escpid'));
    const runner2 = readPid(join(dir, 'runnerpid'));
    started.push(escapee2);
    process.kill(runner2, 'SIGKILL');
    await until(() => !graph2.admission.open);
    const afterLoss = { admission: graph2.admission, service: service.admission, escapee: snapshot(escapee2, [join(home, 'service.lock'), graph2.lockPath]) };
    let spawnAfterLoss: unknown;
    try {
      await graph2.spawn({ cwd: graph2.repository, args: ['status'], env: {} });
      spawnAfterLoss = 'ran';
    } catch (err) {
      spawnAfterLoss = { code: (err as { code?: string }).code, message: (err as Error).message };
    }
    const stop = await service.stop();
    const replacementWhileEscapee = await refusal(home, git);
    process.kill(escapee2, 'SIGTERM');
    await until(() => !running(escapee2));
    const replacementAfter = await refusal(home, git);
    report.D_escapee = {
      gitIsTestDouble: true,
      result,
      answeredMs,
      during,
      drainPendingWhileEscapeeAlive: pendingAfter500ms,
      drained,
      runnerLoss: { afterLoss, spawnAfterLoss, stop, replacementWhileEscapee, replacementAfter },
    };
  }

  // ── E. auto-maintenance: managed (no detach) vs direct default (detach) ─
  {
    const home = newHome('E-maintenance');
    const service = await open(home);
    const graph = await service.openGraph(newUlid(), { create: true });
    const store = await graph.store({ create: true });
    const objects = join(graph.repository, '.git', 'objects');
    for (let i = 0, in17 = 0; in17 < 40; i += 1) if (writeLooseBlob(objects, `loose ${i}\n`).startsWith('17')) in17 += 1;
    const before = readdirSync(join(objects, '17')).length;
    const created = await store.serverCreateNode(newUlid(), { type: 'doc', title: 'maintenance due' }, op());
    const after = existsSync(join(objects, '17')) ? readdirSync(join(objects, '17')).length : 0;
    // A Git process still alive when the commit is answered — a detached
    // maintenance or gc above all — is what an escape would look like. Runners
    // (`ork-service-hos`) finishing their own exit are listed separately.
    const gitProcesses = (list: Array<Record<string, unknown>>) => list.filter((p) => p.comm === 'git');
    const atAnswer = processesMentioning(graph.repository);
    await until(() => graph.live === 0);
    const settled = processesMentioning(graph.repository);
    const managed = {
      outcome: created.outcome,
      loose17Before: before,
      loose17AfterCommitAnswered: after,
      // Runners still finishing their own exit at the answer are listed; a
      // maintenance or gc process among them would be a detached escape.
      processesAtAnswer: atAnswer.map((p) => ({ pid: p.pid, comm: p.comm, cmd: String(p.cmd).replace(/ -c [^ ]+/g, '') })),
      gitProcessesAtAnswer: gitProcesses(atAnswer),
      processesAfterRunnersSettled: settled,
      survivors: [...graph.survivors],
    };
    await service.stop();

    // The control, outside the service: the same Git with its defaults.
    const control = join(box, 'E-control');
    const env = { PATH: `${dirname(GIT)}:/usr/bin:/bin`, HOME: join(box, 'E-control-home'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    mkdirSync(env.HOME);
    execFileSync(GIT, ['init', '-q', control], { env });
    const cobjects = join(control, '.git', 'objects');
    for (let i = 0, in17 = 0; in17 < 40; i += 1) if (writeLooseBlob(cobjects, `loose ${i}\n`).startsWith('17')) in17 += 1;
    writeFileSync(join(control, 'f'), 'x\n');
    execFileSync(GIT, ['-C', control, 'add', 'f'], { env });
    execFileSync(GIT, ['-C', control, '-c', 'user.name=c', '-c', 'user.email=c@x', 'commit', '-q', '-m', 'c'], { env });
    const detached = processesMentioning(control);
    await until(() => processesMentioning(control).length === 0, 20_000);
    report.E_autoMaintenance = { managed, directDefaultControl: { gitProcessesLeftAfterCommitReturned: detached } };
  }

  // ── F. signed history: no signing program runs; the service restarts ──
  {
    const home = newHome('F-signed');
    const graphId = newUlid();
    let service = await open(home);
    const graph = await service.openGraph(graphId, { create: true });
    const store = await graph.store({ create: true });
    await store.serverCreateNode(newUlid(), { type: 'doc', title: 'before signing' }, op());
    const fixtureEnv = { PATH: `${dirname(GIT)}:/usr/bin:/bin`, HOME: box, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
    const fixture = (...args: string[]) => execFileSync(GIT, args, { cwd: graph.worktree, env: fixtureEnv, encoding: 'utf8' }).trim();
    const head = fixture('rev-parse', 'HEAD');
    const object = [
      `tree ${fixture('rev-parse', 'HEAD^{tree}')}`,
      `parent ${head}`,
      'author Imported <i@example.invalid> 1700000000 +0000',
      'committer Imported <i@example.invalid> 1700000000 +0000',
      'gpgsig -----BEGIN PGP SIGNATURE-----',
      ' ',
      ' iQEzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAFAmcAAAAACgkQAAAAAAAA',
      ' =AAAA',
      ' -----END PGP SIGNATURE-----',
      '',
      'imported: signed commit',
      '',
    ].join('\n');
    writeFileSync(join(box, 'F-commit'), object);
    const signed = fixture('hash-object', '-t', 'commit', '-w', join(box, 'F-commit'));
    fixture('update-ref', 'refs/heads/orchestrator', signed, head);
    const marker = `F-SIGNED-PHASE-${randomUUID()}`;
    // A marker exec so the strace can be cut to this scenario's managed phase.
    spawnSync('/bin/true', [marker]);
    const refusals: Array<Record<string, unknown>> = [];
    for (const format of ['--format=%G?', '--format=%GS %GK']) {
      try {
        await graph.spawn({ cwd: graph.worktree, args: ['log', '-1', format], env: {} });
        refusals.push({ format, refused: false });
      } catch (err) {
        refusals.push({ format, refused: true, code: (err as { code?: string }).code });
      }
    }
    await store.load(true);
    const activity = await store.activityLog(20);
    const after = await store.serverCreateNode(newUlid(), { type: 'doc', title: 'after signing' }, op());
    const scratchHome = readdirSync(join(home, 'git-env', 'home'));
    await graph.close();
    await service.stop();
    spawnSync('/bin/true', [`${marker}-END`]);
    let restarted: Record<string, unknown>;
    try {
      service = await open(home);
      await (await service.openGraph(graphId)).close();
      await service.stop();
      restarted = { reopened: true };
    } catch (err) {
      restarted = { reopened: false, code: (err as { code?: string }).code, message: (err as Error).message };
    }
    report.F_signedHistory = {
      signedCommit: signed,
      signedHeader: fixture('cat-file', '-p', signed).includes('gpgsig '),
      phaseMarker: marker,
      refusals,
      activityIncludesSigned: activity.some((c) => c.hash === signed),
      writeAfterSigned: after.outcome,
      scratchHomeAfterReads: scratchHome,
      restarted,
    };
  }

  // ── G. a pre-existing lock file wider than owner-only ──────────────────
  {
    const home = newHome('G-lock-mode');
    const lock = join(home, 'service.lock');
    writeFileSync(lock, '');
    execFileSync('chmod', ['644', lock]);
    const before = lockFile(lock);
    const refused = await refusal(home, GIT);
    report.G_lockMode = { before, refused, after: lockFile(lock) };
  }
} finally {
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
  writeFileSync(OUT, `${JSON.stringify(report, (_, v) => (typeof v === 'bigint' ? String(v) : v), 2)}\n`);
}
// The disposable box is left for the caller to remove *after* any syscall
// trace has ended, so the only unlink a trace of this process can show is
// none at all.
console.log(`wrote ${OUT}; remove ${box} when done`);
process.exit(0);
