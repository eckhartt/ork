#!/usr/bin/env bun
/**
 * The gate-7 budget measurement.
 *
 * The deterministic half of testing gate 7 is already proved in process, by
 * `packages/daemon/test/localStateDriver.test.ts`: a callback pending at the
 * first connection release runs before the second following transaction, with
 * 200 writes and with 2000, for transactions and for standalone queries, and
 * an uncontended write takes no yield at all. That is the *rule*, and it is a
 * rule about ordering, which is why it can be asserted rather than timed.
 *
 * This is the other half — the numbers — and the specification
 * (`01M21RJYQP`, decision 6 and testing gate 7) fixes every term of it:
 *
 *   "Measure on the packaged smoke fixture on the recorded machine and
 *   storage: a fresh database per run, automatic checkpointing disabled for
 *   the budget runs and that setting recorded, the file reset between runs,
 *   and each run's 99th percentile taken first with the gate applied to the
 *   median of those per-run values; over 100 runs of the same burst, with 20
 *   unrelated RPCs per run submitted at positions spread uniformly through
 *   the burst, each RPC's added dispatch delay, measured from the daemon
 *   accepting the request to its handler starting and minus the median of the
 *   same measurement with no burst, is under 5 ms at the per-run 99th
 *   percentile over those 20; the synchronous transaction call's duration is
 *   under 2 ms at the 99th percentile, with enqueue-to-acknowledgement
 *   reported separately; exceeding either threshold fails the gate;
 *   checkpoint cost is measured and reported on its own, outside the budget."
 *
 * Read literally, and implemented literally. Three notes on what the words
 * are taken to mean, because a measurement whose definitions are implicit is
 * not evidence:
 *
 * 1. **"the packaged smoke fixture"** is the fixture, not the RPC surface: a
 *    real Ork home under the OS temp directory, its `state.sqlite3` built by
 *    the shipped ladder through `openLocalState` — the same code path the
 *    packaged daemon runs on start — with the pragmas the specification fixes
 *    (WAL, `synchronous = FULL`, foreign keys). The burst has to share an
 *    event loop with the dispatch it is competing against, so it cannot be
 *    driven from outside the process it is measuring.
 *
 * 2. **"unrelated RPC"** is a real HTTP request over a real Unix socket,
 *    served by a `node:http` server on the same event loop. That is the
 *    daemon's own dispatch path (`packages/daemon/src/server.ts` binds
 *    `daemon.sock` the same way); what makes it unrelated is that nothing in
 *    the burst awaits it and its handler touches no local state.
 *
 * 3. **"from the daemon accepting the request to its handler starting"** is
 *    the socket's `connection` event to the first line of the request
 *    handler. Client-send to handler-start is reported alongside it, because
 *    it is the number a user would feel, but the gate is applied to the one
 *    the specification names.
 *
 * The numbers this prints belong in release evidence together with the
 * machine and the settings, which it prints too. Run it after the bundler, on
 * an otherwise idle machine:
 *
 *   bun scripts/local-state-budget.mjs
 *   bun scripts/local-state-budget.mjs --runs 10        # a smoke of the harness
 *   bun scripts/local-state-budget.mjs --json out.json
 */
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, tmpdir, totalmem, type as osType, release as osRelease } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

// The same guard `scripts/smoke-resources.mjs` opens with, for the same
// reason: under Node this would measure a runtime nothing here ships on.
if (!process.versions.bun) {
  console.error('local-state-budget runs on Bun 1.4.2 or newer: bun scripts/local-state-budget.mjs');
  process.exit(1);
}

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = argv.indexOf(name);
  return at === -1 ? fallback : argv[at + 1];
};

/** The gate's own numbers, in milliseconds. */
const DISPATCH_BUDGET_MS = 5;
const TRANSACTION_BUDGET_MS = 2;

const RUNS = Number(flag('--runs', '100'));
const WRITES = Number(flag('--writes', '200'));
const RPCS = Number(flag('--rpcs', '20'));
const JSON_OUT = flag('--json', null);

// ── statistics ──────────────────────────────────────────────────────────

/**
 * The 99th percentile by nearest-rank, which is the only definition that
 * behaves sensibly on 20 samples: the smallest value at or above which 99% of
 * the sample sits. On 20 samples that is the maximum, and it should be — a
 * budget stated at the 99th percentile of twenty is a budget on the worst of
 * them, and interpolating would quietly report something smaller than
 * anything measured.
 */
function p99(values) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil(0.99 * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

function median(values) {
  if (values.length === 0) return Number.NaN;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const ms = (value) => (Number.isNaN(value) ? 'n/a' : `${value.toFixed(3)} ms`);

// ── the unrelated dispatch path ─────────────────────────────────────────

/**
 * An HTTP server on a Unix socket, and a client that can ask it one question
 * and be told how long each stage took.
 *
 * `acceptedAt` is stamped in the `connection` event — the moment the runtime
 * accepted the socket — and read again at the top of the request handler.
 * Nothing between them belongs to this server: the gap is the dispatch the
 * burst is competing with.
 */
async function dispatchPath(socketPath) {
  const acceptedAt = new WeakMap();
  const server = http.createServer((req, res) => {
    const startedAt = performance.now();
    const accepted = acceptedAt.get(req.socket) ?? startedAt;
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ accepted, startedAt }));
  });
  server.on('connection', (socket) => acceptedAt.set(socket, performance.now()));
  await new Promise((resolve) => server.listen(socketPath, resolve));

  /** One request. Resolves with accept→handler and send→handler, in ms. */
  const call = () =>
    new Promise((resolve, reject) => {
      const sentAt = performance.now();
      const req = http.request({ socketPath, path: '/health', method: 'GET' }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => {
          try {
            const { accepted, startedAt } = JSON.parse(body);
            resolve({ dispatch: startedAt - accepted, endToEnd: startedAt - sentAt });
          } catch (err) {
            reject(err);
          }
        });
      });
      req.on('error', reject);
      req.end();
    });

  return { call, close: () => new Promise((resolve) => server.close(resolve)) };
}

// ── one run ─────────────────────────────────────────────────────────────

const { openLocalState } = await import(join(root, 'packages/daemon/dist/state/open.js'));

/** A registration row whose display name is a 4 KB snapshot-sized payload. */
function row(i) {
  return {
    id: `reg-${i}`,
    common_dir: `/tmp/repo-${i}/.git`,
    fingerprint_device: '16777232',
    fingerprint_inode: String(1000 + i),
    fingerprint_birth: '2026-09-09T00:00:00.000000000Z',
    last_checkout: `/tmp/repo-${i}`,
    display_name: 'x'.repeat(4096),
    last_opened_at: new Date(1_700_000_000_000 + i).toISOString(),
    availability: 'available',
    import_phase: null,
  };
}

/**
 * Time every synchronous SQLite call, and attribute the ones between BEGIN and
 * COMMIT to their transaction.
 *
 * "The synchronous transaction call's duration" is exactly this sum: the time
 * the runtime spends inside `bun:sqlite` while the driver holds its one
 * connection and the event loop can do nothing else. Timing the awaited
 * `execute()` instead would fold in promise scheduling, which is the thing the
 * fairness rule deliberately adds.
 */
function instrument(handle) {
  const transactions = [];
  let open = null;
  const original = handle.query.bind(handle);
  // `bun:sqlite` caches prepared statements by SQL text, so the same object
  // comes back for every BEGIN, every INSERT and every COMMIT. Wrapping it on
  // each call would wrap the previous wrapper — two hundred deep by the end of
  // a burst, and every duration the sum of every earlier one. Wrap each
  // statement exactly once.
  const wrapped = new WeakSet();
  handle.query = (sql) => {
    const stmt = original(sql);
    if (wrapped.has(stmt)) return stmt;
    wrapped.add(stmt);
    const kind = String(sql).trim().slice(0, 6).toLowerCase();
    const time = (fn) =>
      (...args) => {
        const started = performance.now();
        try {
          return fn(...args);
        } finally {
          const took = performance.now() - started;
          if (kind === 'begin') open = took;
          else if (open !== null) {
            open += took;
            if (kind === 'commit') {
              transactions.push(open);
              open = null;
            }
          }
        }
      };
    const all = stmt.all.bind(stmt);
    const run = stmt.run.bind(stmt);
    stmt.all = time(all);
    stmt.run = time(run);
    return stmt;
  };
  return transactions;
}

async function oneRun(box, index) {
  const home = join(box, `run-${index}`);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const socketPath = join(home, 'dispatch.sock');

  // A fresh database per run, built by the shipped ladder.
  const { db, handle } = await openLocalState({ home });

  // Automatic checkpointing off, and read back so the value in the evidence is
  // the one SQLite actually holds rather than the one we asked for. WAL frames
  // then accumulate for the whole burst and are checkpointed once, on purpose,
  // at the end — which is what makes checkpoint cost measurable on its own.
  handle.exec('pragma wal_autocheckpoint = 0');
  const settings = {
    wal_autocheckpoint: handle.query('pragma wal_autocheckpoint').get()?.wal_autocheckpoint ?? null,
    journal_mode: handle.query('pragma journal_mode').get()?.journal_mode ?? null,
    synchronous: handle.query('pragma synchronous').get()?.synchronous ?? null,
    page_size: handle.query('pragma page_size').get()?.page_size ?? null,
  };

  const transactionTimes = instrument(handle);
  const { call, close } = await dispatchPath(socketPath);

  try {
    // ── the baseline: the same measurement with no burst ────────────────
    const baseline = [];
    for (let i = 0; i < RPCS; i += 1) baseline.push((await call()).dispatch);
    const baselineMedian = median(baseline);

    // ── the burst, with the RPCs spread uniformly through it ────────────
    const every = Math.max(1, Math.floor(WRITES / RPCS));
    const dispatch = [];
    const endToEnd = [];
    const inFlight = [];
    const acks = [];

    let entered = 0;
    const writes = Array.from({ length: WRITES }, (_, i) => {
      const enqueuedAt = performance.now();
      return db
        .transaction()
        .execute(async (tx) => {
          entered += 1;
          // Position i of the burst, by transactions that have had the
          // connection — not by wall clock, which the burst itself distorts.
          if (entered % every === 0 && inFlight.length < RPCS) {
            inFlight.push(
              call().then((sample) => {
                dispatch.push(sample.dispatch - baselineMedian);
                endToEnd.push(sample.endToEnd);
              }),
            );
          }
          await tx.insertInto('registrations').values(row(i)).execute();
        })
        .then(() => acks.push(performance.now() - enqueuedAt));
    });

    await Promise.all(writes);
    await Promise.all(inFlight);

    // ── checkpoint cost, on its own, outside the budget ─────────────────
    const checkpointStarted = performance.now();
    const checkpoint = handle.query('pragma wal_checkpoint(TRUNCATE)').get();
    const checkpointMs = performance.now() - checkpointStarted;

    return {
      settings,
      dispatchP99: p99(dispatch),
      endToEndP99: p99(endToEnd),
      transactionP99: p99(transactionTimes),
      ackP99: p99(acks),
      checkpointMs,
      checkpoint,
      baselineMedian,
      samples: {
        dispatch: dispatch.length,
        transactions: transactionTimes.length,
        acks: acks.length,
      },
    };
  } finally {
    await close();
    await db.destroy();
    handle.close();
    // The file is reset between runs by never reusing one: each run has its
    // own home, and the previous one goes now rather than at exit, so a
    // hundred 4 MB databases are never on the disk at once.
    rmSync(home, { recursive: true, force: true });
  }
}

// ── the machine, recorded with the numbers ──────────────────────────────

function machine() {
  const sysctl = (name) => {
    try {
      return execFileSync('sysctl', ['-n', name], { encoding: 'utf8' }).trim();
    } catch {
      return null;
    }
  };
  return {
    os: `${osType()} ${osRelease()}`,
    model: sysctl('hw.model'),
    cpu: sysctl('machdep.cpu.brand_string') ?? `${cpus()[0]?.model ?? 'unknown'}`,
    cores: cpus().length,
    memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
    bun: process.versions.bun,
    storage: tmpdir(),
    at: new Date().toISOString(),
  };
}

// ── the report ──────────────────────────────────────────────────────────

const box = mkdtempSync(join(tmpdir(), 'ork-budget-'));
const runs = [];
try {
  console.log(
    `gate 7: ${RUNS} runs of ${WRITES} writes with ${RPCS} unrelated RPCs each, on bun ${process.versions.bun}`,
  );
  for (let i = 0; i < RUNS; i += 1) {
    runs.push(await oneRun(box, i));
    if ((i + 1) % 10 === 0) process.stdout.write(`  ${i + 1}/${RUNS}\n`);
  }
} finally {
  rmSync(box, { recursive: true, force: true });
}

// The gate is applied to the median of the per-run 99th percentiles, in that
// order: percentile first, within a run, then the median across runs.
const dispatchMedianOfP99 = median(runs.map((run) => run.dispatchP99));
const transactionMedianOfP99 = median(runs.map((run) => run.transactionP99));
const ackMedianOfP99 = median(runs.map((run) => run.ackP99));
const endToEndMedianOfP99 = median(runs.map((run) => run.endToEndP99));
const checkpointMedian = median(runs.map((run) => run.checkpointMs));
const checkpointP99 = p99(runs.map((run) => run.checkpointMs));

const report = {
  gate: 7,
  runs: RUNS,
  writesPerRun: WRITES,
  rpcsPerRun: RPCS,
  machine: machine(),
  settings: runs[0]?.settings ?? null,
  budget: {
    addedDispatchDelay: {
      medianOfPerRunP99Ms: dispatchMedianOfP99,
      budgetMs: DISPATCH_BUDGET_MS,
      within: dispatchMedianOfP99 < DISPATCH_BUDGET_MS,
    },
    synchronousTransaction: {
      medianOfPerRunP99Ms: transactionMedianOfP99,
      budgetMs: TRANSACTION_BUDGET_MS,
      within: transactionMedianOfP99 < TRANSACTION_BUDGET_MS,
    },
  },
  reportedSeparately: {
    enqueueToAcknowledgementMedianOfPerRunP99Ms: ackMedianOfP99,
    sendToHandlerMedianOfPerRunP99Ms: endToEndMedianOfP99,
    checkpointTruncateMedianMs: checkpointMedian,
    checkpointTruncateP99Ms: checkpointP99,
  },
  perRun: runs.map((run) => ({
    dispatchP99Ms: run.dispatchP99,
    transactionP99Ms: run.transactionP99,
    ackP99Ms: run.ackP99,
    checkpointMs: run.checkpointMs,
    baselineMedianMs: run.baselineMedian,
  })),
};

const machineInfo = report.machine;
console.log('');
console.log(`machine     ${machineInfo.model ?? 'unknown'} — ${machineInfo.cpu}, ${machineInfo.cores} cores, ${machineInfo.memoryGiB} GiB`);
console.log(`            ${machineInfo.os}, bun ${machineInfo.bun}, storage under ${machineInfo.storage}`);
console.log(
  `settings    wal_autocheckpoint=${report.settings?.wal_autocheckpoint} journal_mode=${report.settings?.journal_mode} synchronous=${report.settings?.synchronous} page_size=${report.settings?.page_size}`,
);
console.log('');
console.log('budget (median of the per-run 99th percentiles)');
console.log(
  `  added dispatch delay        ${ms(dispatchMedianOfP99)}   budget ${DISPATCH_BUDGET_MS} ms   ${report.budget.addedDispatchDelay.within ? 'ok' : 'FAIL'}`,
);
console.log(
  `  synchronous transaction     ${ms(transactionMedianOfP99)}   budget ${TRANSACTION_BUDGET_MS} ms   ${report.budget.synchronousTransaction.within ? 'ok' : 'FAIL'}`,
);
console.log('');
console.log('reported separately, outside the budget');
console.log(`  enqueue to acknowledgement  ${ms(ackMedianOfP99)}`);
console.log(`  send to handler start       ${ms(endToEndMedianOfP99)}`);
console.log(`  wal_checkpoint(TRUNCATE)    ${ms(checkpointMedian)} median, ${ms(checkpointP99)} at p99`);

if (JSON_OUT !== null) {
  writeFileSync(JSON_OUT, JSON.stringify(report, null, 2) + '\n');
  console.log(`\nwrote ${JSON_OUT}`);
}

const failed =
  !report.budget.addedDispatchDelay.within || !report.budget.synchronousTransaction.within;
process.exit(failed ? 1 : 0);
