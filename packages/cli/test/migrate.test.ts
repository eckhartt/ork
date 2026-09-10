import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

const execFileP = promisify(execFile);
const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');

/**
 * `ork migrate` driven as the binary, against a data branch built to look like
 * one from before the rework — the state every existing repo is in, and the
 * only state the command is ever run against.
 */

let scratch: string[] = [];

afterEach(async () => {
  for (const dir of scratch) await rm(dir, { recursive: true, force: true });
  scratch = [];
});

/**
 * Stop the service these commands elected.
 *
 * Every `ork` here runs with the ambient `ORK_HOME` — `scripts/test-home.mjs`'s
 * throwaway one — and since the CLI stopped opening stores directly, the first
 * command in a home *elects a service* there and leaves it running. Three of
 * them were found idling after a full run. A stopped home is not a broken one:
 * the next command elects again.
 */
afterAll(async () => {
  await new Promise<void>((done) => {
    execFile(process.execPath, [CLI, 'daemon', 'stop', '--json'], () => done());
  });
});

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function ork(cwd: string, args: string[]): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    execFile(process.execPath, [CLI, ...args], { cwd }, (err, stdout, stderr) => {
      resolvePromise({ stdout, stderr, code: err ? ((err as { code?: number }).code ?? 1) : 0 });
    });
  });
}

async function orkJson(cwd: string, args: string[]): Promise<any> {
  const result = await ork(cwd, [...args, '--json']);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

const LEGACY_CONFIG = `edgeTypes:
  - relates
  - implements
  - supersedes
  - blocks

types:
  feature:
    bindings: [pr, branch]
    worktree: true
    session:
      prompt: feature.md
      closeTemplate: close.md
    chips: [claimed, ticket]
  doc:
    contextWeight: 0.6
  decision:
    freezeAtDone: true
    chips: [ticket, claimed, hitl]
`;

interface Spec {
  name: string;
  type: string;
  /** Statuses in order; the first is the create commit, the rest transitions. */
  trail: string[];
}

const FIXTURE: Spec[] = [
  { name: 'ticket', type: 'feature', trail: ['idea'] },
  { name: 'record', type: 'doc', trail: ['done'] },
  // Same shape as `record`; only the override table tells them apart.
  { name: 'glossary', type: 'doc', trail: ['done'] },
  // Archived after a status the log recorded: recoverable.
  { name: 'shelved', type: 'feature', trail: ['idea', 'active', 'archived'] },
  // Born archived: nothing to recover, so the decision fallback answers.
  { name: 'dead-question', type: 'decision', trail: ['archived'] },
];

interface Fixture {
  repo: string;
  dataDir: string;
  ids: Record<string, string>;
}

/** A ULID with a recognizable tail, so a failing assertion names the node. */
function fixtureId(index: number): string {
  return `01KZZ${String(index).padStart(2, '0')}00000000000000000${String(index).padStart(1, '0')}`.slice(0, 26);
}

async function dataCommit(dataDir: string, subject: string): Promise<void> {
  await execFileP('git', ['add', '-A'], { cwd: dataDir });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', subject],
    { cwd: dataDir },
  );
}

async function legacyRepo(): Promise<Fixture> {
  const repo = await mkdtemp(join(tmpdir(), 'ork-migrate-cli-'));
  scratch.push(repo);
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
  const init = await orkJson(repo, ['init']);
  const dataDir: string = init.dataDir;

  await writeFile(join(dataDir, 'manifest.json'), JSON.stringify({ format: 1 }) + '\n');
  await writeFile(join(dataDir, 'config.yml'), LEGACY_CONFIG);
  await rm(join(dataDir, 'prompts', 'spike.md'), { force: true });
  await dataCommit(dataDir, 'chore: a branch from before the rework');

  const ids: Record<string, string> = {};
  for (const [index, spec] of FIXTURE.entries()) {
    const id = fixtureId(index + 10);
    ids[spec.name] = id;
    const file = join(dataDir, 'nodes', `${id}-${spec.name}.md`);
    for (const [step, status] of spec.trail.entries()) {
      await writeFile(
        file,
        `---\nid: ${id}\ntype: ${spec.type}\ntitle: ${spec.name}\nstatus: ${status}\n---\nThe body of ${spec.name}.\n`,
      );
      await dataCommit(
        dataDir,
        step === 0 ? `node: create ${id} ${spec.name}` : `node: status ${id} → ${status}`,
      );
    }
  }
  return { repo, dataDir, ids };
}

async function writeOverrides(fixture: Fixture): Promise<string> {
  const path = join(fixture.repo, 'overrides.yml');
  await writeFile(path, `overrides:\n  ${fixture.ids.glossary}: living\n`);
  return path;
}

async function stampOf(dataDir: string): Promise<unknown> {
  return JSON.parse(await readFile(join(dataDir, 'manifest.json'), 'utf8')).format;
}

async function headSha(dataDir: string): Promise<string> {
  const { stdout } = await execFileP('git', ['rev-parse', 'HEAD'], { cwd: dataDir });
  return stdout.trim();
}

describe('ork migrate', () => {
  it('rewrites the branch in one commit and the graph reads back in the new vocabulary', async () => {
    const fixture = await legacyRepo();
    expect(await stampOf(fixture.dataDir)).toBe(1);

    const result = await orkJson(fixture.repo, [
      'migrate',
      '--overrides',
      await writeOverrides(fixture),
    ]);
    expect(result.commit).toBeTypeOf('string');
    expect(result.format).toEqual({ from: 1, to: 2 });
    expect(await stampOf(fixture.dataDir)).toBe(2);
    expect(await headSha(fixture.dataDir)).toBe(result.commit);

    // Format 1 goes to 2 and then to 3, in that order and through two tools:
    // this build serves format 3, so the branch is migrate-required until the
    // second conversion runs, and the refusal names it (`01M21W89QQ`).
    const midway = await ork(fixture.repo, ['ls', '--all']);
    expect(midway.code).toBe(1);
    expect(midway.stderr).toMatch(/ORK_MIGRATE_REQUIRED|format 2/);
    expect(midway.stderr).toMatch(/ork migrate --shared-daemon/);

    const converted = await orkJson(fixture.repo, ['migrate', '--shared-daemon']);
    expect(converted.format).toEqual({ from: 2, to: 3 });
    expect(await stampOf(fixture.dataDir)).toBe(3);

    // The binary reads its own migrated branch, and every dead word is gone.
    const listed = await orkJson(fixture.repo, ['ls', '--all']);
    const byTitle = Object.fromEntries(listed.nodes.map((node: any) => [node.title, node]));
    expect(byTitle.ticket.status).toBe('todo');
    expect(byTitle.record.status).toBe('filed');
    // The override, which is the only thing separating it from `record`.
    expect(byTitle.glossary.status).toBe('living');
    // Recovered from the commit subject that recorded it before archiving.
    expect(byTitle.shelved.status).toBe('active');
    expect(byTitle.shelved.archived).toBe(true);
    // Nothing to recover: the decision fallback.
    expect(byTitle['dead-question'].status).toBe('moot');
    expect(byTitle['dead-question'].archived).toBe(true);
    expect(listed.problems).toEqual([]);
    for (const node of listed.nodes) expect(node.status).not.toBe('archived');

    // The taxonomy the branch now carries is the one the binary teaches.
    const info = await ork(fixture.repo, ['info']);
    expect(info.stdout).toMatch(/^ {2}spike {5}todo \| active \| done \| dropped$/m);
    expect(info.stdout).toMatch(/^ {2}doc {7}planned \| draft \| living \| filed \| retired$/m);
  });

  it('is a no-op the second time, and says so', async () => {
    const fixture = await legacyRepo();
    await orkJson(fixture.repo, ['migrate', '--overrides', await writeOverrides(fixture)]);
    const sha = await headSha(fixture.dataDir);

    // Without the table this time: the second run must not re-file the living
    // document, or re-running the tool would be a quiet way to lose the
    // exceptions somebody made deliberately.
    const again = await ork(fixture.repo, ['migrate']);
    expect(again.code).toBe(0);
    expect(again.stdout).toMatch(/already migrated/);
    expect(await headSha(fixture.dataDir)).toBe(sha);
    await orkJson(fixture.repo, ['migrate', '--shared-daemon']);
    const listed = await orkJson(fixture.repo, ['ls', '--all']);
    expect(listed.nodes.find((node: any) => node.title === 'glossary').status).toBe('living');
  });

  it('a dry run prints every node it would move and writes nothing', async () => {
    const fixture = await legacyRepo();
    const sha = await headSha(fixture.dataDir);
    const dry = await ork(fixture.repo, [
      'migrate',
      '--dry-run',
      '--overrides',
      await writeOverrides(fixture),
    ]);
    expect(dry.code).toBe(0);
    expect(dry.stdout).toMatch(/dry run — nothing written/);
    expect(dry.stdout).toMatch(/idea → todo {2}\(category\)/);
    expect(dry.stdout).toMatch(/done → living {2}\(override\)/);
    expect(dry.stdout).toMatch(/archived → active {2}\(recovered via subject\)/);
    expect(dry.stdout).toMatch(/archived → moot {2}\(fallback via fallback\)/);
    expect(await headSha(fixture.dataDir)).toBe(sha);
    expect(await stampOf(fixture.dataDir)).toBe(1);
  });

  it('refuses an override the branch cannot honor, and changes nothing', async () => {
    const fixture = await legacyRepo();
    const path = join(fixture.repo, 'bad.yml');
    await writeFile(path, `overrides:\n  ${fixture.ids.record}: ruled\n`);
    const sha = await headSha(fixture.dataDir);
    const failed = await ork(fixture.repo, ['migrate', '--overrides', path]);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toMatch(/'ruled' is not a status of type 'doc'/);
    expect(await headSha(fixture.dataDir)).toBe(sha);
    expect(await stampOf(fixture.dataDir)).toBe(1);
  });

  /**
   * The gate and the tool are two halves of one mechanism: the binary refuses
   * data it does not understand and names the command that fixes it. This pins
   * the refusal's wording from the real binary; that the cutover's own bounds
   * refuse an unmigrated branch until this tool runs is pinned in core, where
   * the bounds can be passed as arguments instead of shipped.
   */
  it('is the command the format error names, and it will not run backwards', async () => {
    const fixture = await legacyRepo();
    await writeFile(join(fixture.dataDir, 'manifest.json'), JSON.stringify({ format: 9 }) + '\n');
    await dataCommit(fixture.dataDir, 'chore: a branch from the future');

    const listed = await ork(fixture.repo, ['ls']);
    expect(listed.code).toBe(1);
    // The service's refusal, not the library gate's: a format past this build
    // has no state and no remedy but a newer ork (`ORK_GRAPH_FORMAT_UNSUPPORTED`).
    expect(listed.stderr).toMatch(/newer ork wrote it/);

    // And the tool declines to "fix" it by rewriting newer data to an older
    // shape, which is exactly what the stamp exists to stop.
    const migrated = await ork(fixture.repo, ['migrate']);
    expect(migrated.code).toBe(1);
    expect(migrated.stderr).toMatch(/newer than this build's 3 — upgrade ork/);
    const shared = await ork(fixture.repo, ['migrate', '--shared-daemon']);
    expect(shared.code).toBe(1);
    expect(shared.stderr).toMatch(/newer ork wrote it/);
  });
});
