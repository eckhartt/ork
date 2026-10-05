/**
 * A managed API service, reduced to the one thing the ownership tests are
 * about: it opens a disposable service home and graph under their permanent
 * locks, starts one supervised Git child, and waits to be killed.
 *
 * A separate process because the fact under test is what survives a SIGKILL
 * of the service, and a suite cannot SIGKILL itself.
 *
 *     bun managed-holder.ts <home> <runner> <git> <graphId> [git args…]
 *
 * Prints one JSON line — `{"ok":true,"pid":…,"homeLockFd":…,"graphLockFd":…}`
 * — once the child has been started, then never exits on its own.
 */
import { openManagedService } from '../../src/supervised.js';

const [home, runner, git, graphId, ...args] = process.argv.slice(2);
if (home === undefined || runner === undefined || git === undefined || graphId === undefined) {
  process.stderr.write('usage: managed-holder <home> <runner> <git> <graphId> [git args…]\n');
  process.exit(2);
}

try {
  const service = await openManagedService({
    home,
    runner,
    git,
    identity: { name: 'ork-test-service', email: 'service@ork.invalid' },
  });
  const graph = await service.openGraph(graphId, { create: true });
  // Deliberately not awaited: the child blocks until the test lets it go,
  // and this process must be alive and killable while it does.
  void graph.spawn({ cwd: graph.repository, args, env: {} }).catch(() => {});
  process.stdout.write(`${JSON.stringify({ ok: true, pid: process.pid })}\n`);
} catch (err) {
  process.stdout.write(
    `${JSON.stringify({ ok: false, code: (err as { code?: string }).code, message: (err as Error).message })}\n`,
  );
  process.exit(1);
}
// Nothing here ever resolves. The test kills this process.
await new Promise(() => {});
