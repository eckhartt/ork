/**
 * Managed service state evidence (ticket `01M44WQKHN`, specification
 * `01M44SZ5ZZ` §9, Managed-root identity gate). Not part of `bun run test`:
 * it records the *syscall order* of one protected metadata transaction on the
 * machine it runs on, with provenance, into one JSON file.
 *
 *     bun scripts/managed-state-evidence.ts --git /abs/git-2.42+ --runner /abs/ork-service-host --out FILE
 *
 * The script re-runs itself under `strace -f -y` (the tracer is its parent,
 * so `ptrace_scope=1` permits it), initializes a disposable service, starts
 * it, enrolls a graph, and runs one `transact`, bracketed by two failing
 * `openat`s of marker paths. It then extracts the bracketed writes, fsyncs
 * and renames on the witness directory and the service database's WAL, and
 * checks their order: witness written and fsynced, renamed into place, its
 * directory fsynced — all before the WAL commit frame is written and synced
 * — then the confirming witness, likewise, before the transaction returns.
 * Everything it creates is under a fresh temporary directory, printed and
 * left for inspection.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeManagedService, startManagedState } from '../packages/core/src/managedState.js';

const arg = (name: string): string => {
  const i = process.argv.indexOf(name);
  const value = i < 0 ? undefined : process.argv[i + 1];
  if (value === undefined) throw new Error(`${name} is required`);
  return value;
};
const GIT = arg('--git');
const RUNNER = arg('--runner');
const OUT = arg('--out');
const MARK = '/nonexistent/ork-managed-state-evidence';

const mark = (name: string): void => {
  try {
    openSync(`${MARK}-${name}`, 'r');
  } catch {
    // The failing openat is the marker.
  }
};

async function inner(box: string): Promise<void> {
  const roots = { home: join(box, 'home'), hostState: join(box, 'host-state') };
  mkdirSync(roots.home, { mode: 0o700 });
  mkdirSync(roots.hostState, { mode: 0o700 });
  const init = initializeManagedService(roots);
  const { diagnosis, service } = await startManagedState({
    ...roots,
    runner: RUNNER,
    git: GIT,
    identity: { name: 'ork-evidence', email: 'evidence@ork.invalid' },
  });
  if (service === null) throw new Error(`not ready: ${JSON.stringify(diagnosis.reasons)}`);
  const graph = await service.enrollNewGraph();
  mark('begin');
  service.metadata.transact((db) => {
    db.query("insert into maintenance_log (at, actor, action, detail) values ('now', 'evidence', 'evidence', '{}')").run();
  });
  mark('end');
  const expected = service.metadata.expected;
  await service.stop();
  console.log(JSON.stringify({ roots, serviceId: init.serviceId, graphId: graph.graphId, witness: expected }));
}

function outer(): void {
  const box = mkdtempSync(join(tmpdir(), 'ork-managed-state-evidence-'));
  const log = join(box, 'strace.log');
  const run = spawnSync(
    'strace',
    ['-f', '-y', '-s', '200', '-o', log, '-e', 'trace=openat,write,pwrite64,fsync,fdatasync,rename,renameat,renameat2', process.execPath, process.argv[1]!, '--inner', box, '--git', GIT, '--runner', RUNNER, '--out', OUT],
    { encoding: 'utf8' },
  );
  if (run.status !== 0) throw new Error(`inner run failed: ${run.stderr}`);
  const result = JSON.parse(run.stdout.trim().split('\n').at(-1)!);
  const lines = readFileSync(log, 'utf8').split('\n');
  const begin = lines.findIndex((l) => l.includes(`${MARK}-begin`));
  const end = lines.findIndex((l) => l.includes(`${MARK}-end`));
  const witnessDir = join(result.roots.hostState, 'witness');
  const wal = join(result.roots.home, 'service.db-wal');
  const relevant = lines
    .slice(begin + 1, end)
    .filter((l) => l.includes(witnessDir) || l.includes(wal))
    .filter((l) => /\b(write|pwrite64|fsync|fdatasync|rename|renameat2?)\(/.test(l))
    .map((l) => l.replace(/^\d+\s+/, '').replace(/, "(?:[^"\\]|\\.)*"(\.\.\.)?, /, ', <bytes>, '));
  // The order the protocol requires, as kinds of step.
  const kind = (l: string): string => {
    const target = l.includes(wal) ? 'wal' : l.includes('.tmp') ? 'witness-temp' : 'witness-dir';
    const call = /^(\w+)\(/.exec(l)?.[1] ?? '?';
    return `${call.startsWith('rename') ? 'rename' : call === 'pwrite64' ? 'write' : call}:${call.startsWith('rename') ? 'witness' : target}`;
  };
  const steps = relevant.map(kind).filter((k, i, all) => i === 0 || all[i - 1] !== k);
  const want = [
    'write:witness-temp',
    'fsync:witness-temp',
    'rename:witness',
    'fsync:witness-dir',
    'write:wal',
    // SQLite syncs the WAL with fdatasync or fsync, by build.
    'sync:wal',
    'write:witness-temp',
    'fsync:witness-temp',
    'rename:witness',
    'fsync:witness-dir',
  ];
  const normalized = steps.map((s) => s.replace(/^(?:fsync|fdatasync):wal$/, 'sync:wal'));
  const orderHolds = JSON.stringify(normalized) === JSON.stringify(want);
  const sha = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex');
  const report = {
    scenario: 'one protected metadata transaction, traced',
    box,
    provenance: {
      bun: Bun.version,
      git: spawnSync(GIT, ['--version'], { encoding: 'utf8' }).stdout.trim(),
      gitSha256: sha(GIT),
      runnerSha256: sha(RUNNER),
      kernel: spawnSync('uname', ['-sr'], { encoding: 'utf8' }).stdout.trim(),
      filesystem: spawnSync('df', ['-T', box], { encoding: 'utf8' }).stdout.trim().split('\n').at(-1),
      sqlite: spawnSync(process.execPath, ['-e', "console.log(new (require('bun:sqlite').Database)(':memory:').query('select sqlite_version() v').get().v)"], {
        encoding: 'utf8',
      }).stdout.trim(),
      source: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(),
      sourceClean: spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).stdout.trim() === '',
    },
    result,
    syscalls: relevant,
    steps: normalized,
    expectedOrder: want,
    orderHolds,
  };
  writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
  console.log(`${orderHolds ? 'ORDER HOLDS' : 'ORDER DIFFERS'}: ${normalized.join(' → ')}\nreport: ${OUT}\nbox: ${box}`);
  if (!orderHolds) process.exit(1);
}

const innerAt = process.argv.indexOf('--inner');
if (innerAt >= 0) await inner(process.argv[innerAt + 1]!);
else outer();
