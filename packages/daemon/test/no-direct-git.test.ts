import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * No daemon code starts a Git process of its own.
 *
 * "This requires routing every daemon-owned use of the core package's single
 * Git-spawning seam through the supervised runner, while direct use of that
 * seam remains for library and test code" (specification `01M21RJYQP`,
 * decision 2), and the ticket asks for a test that proves it.
 *
 * A source scan, for the same reason `no-direct-store.test.ts` is one: what a
 * behavioural test cannot show is the *absence* of a path. A single
 * `git(cwd, 'commit', …)` left somewhere in the daemon would pass every green
 * suite in this repository — it commits, it returns, nothing fails — and would
 * be a writer holding no lock, which is precisely what a second Ork home
 * cannot see. The fence is only worth anything if every child is inside it, so
 * the rule is enforced on the source and the exceptions are named.
 *
 * The rule itself is narrow and mechanical: **daemon production code does not
 * import `git`, `gitOk` or `lastActivityByNode` from `@ork/core`, and does not
 * construct an `OrkStore` without a `spawnGit`.** Everything that needs Git
 * takes a `GitSeam` from its caller, and the caller in the elected daemon is
 * the runner.
 */

const SRC = join(import.meta.dirname, '..', 'src');

/** Every production source file of the daemon package, path-relative to src. */
async function sources(): Promise<Array<{ file: string; text: string }>> {
  const found: Array<{ file: string; text: string }> = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const at = join(dir, entry.name);
      const name = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(at, name);
      else if (entry.name.endsWith('.ts')) found.push({ file: name, text: await readFile(at, 'utf8') });
    }
  };
  await walk(SRC, '');
  return found;
}

/**
 * The named exceptions, each with the number of calls it is allowed and the
 * reason it has them. A *second* one cannot appear without this test failing,
 * which is the whole point of counting rather than listing.
 *
 * - **`initialize.ts`** is `ork-init`, a one-shot process the chassis spawns
 *   when the daemon reports ORK_NOT_INITIALIZED. It holds no home lock and no
 *   repository lock, because it runs before there is a service to hold either;
 *   there is nothing for its children to inherit. It goes when the chassis
 *   joins the shared daemon (`01M21W8639`) and init runs through the
 *   coordinator.
 * - **`server.ts`** has one, deriving the socket path for the *per-repository*
 *   daemon the chassis still spawns — the branch that only runs when this
 *   process holds no home lock at all. Same ticket retires it.
 */
const ALLOWED: Record<string, { calls: number; why: string }> = {
  'initialize.ts': { calls: 2, why: 'the one-shot ork-init entry, which holds no lock to inherit' },
  'server.ts': { calls: 1, why: 'the per-repository daemon socket path; retires with 01M21W8639' },
};

/** `git(`, `gitOk(` or `lastActivityByNode(` as a bare call, not `seam.git(`. */
const BARE_CALL = /(?<![.\w])(?:git|gitOk|lastActivityByNode)\(/g;

describe('no daemon code spawns git outside the supervised runner', () => {
  it('imports the bare seam only where it is named and counted', async () => {
    const found: Record<string, number> = {};
    for (const { file, text } of await sources()) {
      const hits = text.match(BARE_CALL) ?? [];
      if (hits.length > 0) found[file] = hits.length;
    }
    for (const [file, count] of Object.entries(found)) {
      const allowed = ALLOWED[file];
      expect(
        allowed,
        `${file} calls the core git seam directly ${count} time(s). daemon git children run ` +
          'through the supervised runner (repo/runner.ts) so they inherit the home and ' +
          'repository locks; take a GitSeam from your caller instead',
      ).toBeDefined();
      expect(count, `${file} (${allowed!.why})`).toBe(allowed!.calls);
    }
    // And every named exception still exists, so a stale allowance is noticed
    // rather than quietly protecting nothing.
    expect(Object.keys(found).sort()).toEqual(Object.keys(ALLOWED).sort());
  });

  it('builds no store without a spawner, outside the named exceptions', async () => {
    for (const { file, text } of await sources()) {
      const opens = text.match(/OrkStore\.(?:open|init|openUnchecked)\b/g) ?? [];
      if (opens.length === 0) continue;
      // The two named exceptions above, for the same two reasons: neither
      // branch holds a lock there is anything to inherit from.
      if (file === 'initialize.ts' || file === 'server.ts') continue;
      expect(
        text,
        `${file} builds an OrkStore; it must pass spawnGit so the store's git children are fenced`,
      ).toMatch(/spawnGit/);
    }
  });

  it('routes the repository context through the runner it was built with', async () => {
    const context = await readFile(join(SRC, 'repo', 'context.ts'), 'utf8');
    // The store is constructed with the runner's spawner…
    expect(context).toMatch(/spawnGit:\s*input\.runner\.spawn/);
    // …and the lock is released only after every child of it has exited.
    const close = context.slice(context.indexOf('async close()'));
    expect(close.indexOf('runner.settle()')).toBeLessThan(close.indexOf('lock.release()'));
  });

  it('locates the native host through the artifact manifest, never PATH', async () => {
    const runner = await readFile(join(SRC, 'repo', 'runner.ts'), 'utf8');
    expect(runner).toContain('serviceHostPath()');
    // No PATH search and no environment variable standing in for a build: the
    // executable is only ever the absolute path the manifest resolved, never
    // a bare name the loader would look up, and nothing here reads the
    // environment to decide what to run.
    expect(runner).not.toMatch(/process\.env/);
    expect(runner).not.toMatch(/['"`]ork-service-host['"`]/);
    expect(runner).toMatch(/spawn\(supervision\.host/);
  });

  it('issues no explicit unlock anywhere on the lock path', async () => {
    // "never issue an explicit unlock while another writer can retain a
    // duplicate" — so there is no unlock at all, in either language's half.
    for (const name of ['repo/lock.ts', 'repo/runner.ts', 'repo/context.ts']) {
      const text = await readFile(join(SRC, ...name.split('/')), 'utf8');
      expect(text, `${name} names LOCK_UN`).not.toMatch(/LOCK_UN\b/);
    }
  });
});
