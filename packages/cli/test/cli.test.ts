import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { artifactBuild, homeLockPath, homeOf, parseConfig } from '@ork/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  renderImplementSkill,
  renderInterviewSkill,
  renderSkill,
  renderSpecSkill,
  renderTicketsSkill,
  renderWayfinderSkill,
} from '../src/skill.js';

const execFileP = promisify(execFile);

/**
 * The build this checkout is. The suite and the CLI it spawns are artifacts of
 * the same one — they resolve the same `ork-build.json` at the repo root — so
 * a fake daemon that wants to be talked to has to name it too.
 */
const BUILD = artifactBuild().id;
const CLI = join(import.meta.dirname, '..', 'dist', 'main.js');
const DAEMON = join(import.meta.dirname, '..', '..', 'daemon', 'dist', 'main.js');

let repo: string;
/**
 * The isolated Ork home this whole suite runs against, and the elected
 * service that owns it.
 *
 * Both are new since the CLI started going through the shared daemon
 * (`01M21W82GR`): there is no direct-store path left, so every `ork` here is a
 * client of a real service — and a suite that did not name its own home would
 * elect one in the *user's* home and register its temporary repositories
 * there. `ORK_HOME` is set on this process as well as on every child, because
 * the fake daemons below answer with the home this process selected and the
 * CLI checks an `ORK_SOCKET` override against the home it selected; the two
 * have to be the same home for that comparison to mean anything.
 *
 * The daemon is spawned directly with the home lock in slot 3 rather than
 * elected through the native host, so `bun run test` never needs cargo.
 */
let box: string;
let home: string;
let homeLockFd: number | null = null;
let service: ChildProcess | null = null;

interface RunResult {
  stdout: string;
  stderr: string;
  code: number;
}

async function ork(
  args: string[],
  opts: { input?: string; cwd?: string; env?: Record<string, string> } = {},
): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        cwd: opts.cwd ?? repo,
        // `ORK_HOME` first so a case that wants its own can still override it,
        // and never absent: an `ork` with no home named is an `ork` that would
        // elect a service in the user's real one.
        env: { ...process.env, ORK_HOME: home, ...opts.env },
      },
      (err, stdout, stderr) => {
        resolvePromise({
          stdout,
          stderr,
          code: err ? ((err as { code?: number }).code ?? 1) : 0,
        });
      },
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
    else child.stdin?.end();
  });
}

/**
 * Every status word a generated skill puts inside an `ork` command — the two
 * shapes that carry one: the argument of `ork status` and the value of a
 * `--status` filter. Prose is deliberately not scanned: "a loose idea has
 * arrived" is English, and only what a session would actually run has to be a
 * name the config declares.
 */
function statusWordsIn(skill: string): string[] {
  return [
    ...[...skill.matchAll(/--status ([a-z][a-z-]*)/g)],
    ...[...skill.matchAll(/ork status <[^>]+> ([a-z][a-z-]*)/g)],
  ].map((match) => match[1]!);
}

async function orkJson(args: string[], opts: { input?: string } = {}): Promise<any> {
  const result = await ork([...args, '--json'], opts);
  expect(result.code, result.stdout + result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

/** Start the elected service for `home`, and wait for its hello line. */
async function startService(): Promise<void> {
  homeLockFd = openSync(homeLockPath(home), 'a', 0o600);
  const child = spawn(
    process.execPath,
    [DAEMON, '--home', home, '--home-lock-fd', '3', '--no-ui'],
    {
      stdio: ['ignore', 'pipe', 'pipe', homeLockFd],
      env: { ...process.env, ORK_HOME: home, ORK_ATC_EVENTS_SOCKET: join(box, 'no-atc.sock') },
    },
  );
  service = child;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('the test service never announced itself')), 60_000);
    let out = '';
    child.stdout!.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      const line = out.split('\n')[0];
      if (line === undefined || !out.includes('\n')) return;
      clearTimeout(timer);
      const doc = JSON.parse(line) as { socket?: string; error?: { message: string } };
      if (doc.error) reject(new Error(doc.error.message));
      else resolve();
    });
    child.stderr!.on('data', () => {});
    child.on('error', reject);
  });
}

beforeAll(async () => {
  box = await realpath(await mkdtemp(join(tmpdir(), 'ork-cli-box-')));
  home = join(box, 'home');
  await mkdir(home, { recursive: true, mode: 0o700 });
  process.env.ORK_HOME = home;
  process.env.ORK_ATC_EVENTS_SOCKET = join(box, 'no-atc.sock');
  await startService();
  repo = await mkdtemp(join(tmpdir(), 'ork-cli-'));
  await execFileP('git', ['init', '-b', 'main'], { cwd: repo });
  await execFileP(
    'git',
    ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
    { cwd: repo },
  );
}, 120_000);

afterAll(async () => {
  service?.kill('SIGTERM');
  await new Promise((done) => setTimeout(done, 250));
  service?.kill('SIGKILL');
  if (homeLockFd !== null) closeSync(homeLockFd);
  await rm(repo, { recursive: true, force: true });
  await rm(box, { recursive: true, force: true });
});

describe('ork CLI', () => {
  it('init creates the branch and is idempotent', async () => {
    const first = await orkJson(['init']);
    expect(first.branch).toBe('orchestrator');
    const second = await orkJson(['init']);
    expect(second.branch).toBe('orchestrator');
  });

  it('fails loudly outside an initialized repo', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'ork-noinit-'));
    await execFileP('git', ['init'], { cwd: elsewhere });
    const result = await ork(['ls'], { cwd: elsewhere });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/ork init/);
    await rm(elsewhere, { recursive: true, force: true });
  });

  /**
   * Where `ork status` sends a user it just rejected. Statuses are per type
   * now, so a flat list would be a lie and there is nowhere else to read the
   * legal ones short of opening config.yml.
   */
  it('info prints each type with its own statuses, beside the edge types', async () => {
    const info = await ork(['info']);
    expect(info.code).toBe(0);
    expect(info.stdout).toMatch(/^edges: +relates, implements, supersedes, blocks$/m);
    expect(info.stdout).toMatch(/^ {2}feature {3}todo \| active \| done \| dropped$/m);
    expect(info.stdout).toMatch(/^ {2}decision {2}proposed \| deciding \| ruled \| moot$/m);
    expect(info.stdout).toMatch(/^ {2}doc {7}planned \| draft \| living \| filed \| retired$/m);
    expect(info.stdout).toMatch(/^ {2}session {3}closed$/m);
    // Every type the taxonomy declares is listed, not a chosen few.
    const json = await orkJson(['info']);
    for (const type of Object.keys(json.config.types)) {
      expect(info.stdout, type).toContain(`\n  ${type} `);
    }
  });

  it('creates and lists nodes, resolves prefixes', async () => {
    const group = await orkJson(['create', 'group', 'Build sequence', '--status', 'active']);
    const feature = await orkJson([
      'create',
      'feature',
      'Core graph library',
      '--parent',
      group.id,
      '--status',
      'active',
      '--pr',
      '12',
      '--branch',
      'feat/core',
      '--meta',
      'estimate=L',
    ]);
    expect(feature.parent).toBe(group.id);
    expect(feature.bindings).toEqual({ pr: 12, branch: 'feat/core' });
    expect(feature.meta.estimate).toBe('L');

    const listed = await orkJson(['ls', group.id.slice(0, 20)]);
    expect(listed.nodes.map((n: any) => n.id)).toEqual([feature.id]);

    const shown = await orkJson(['show', 'core-graph-library']);
    expect(shown.id).toBe(feature.id);
  });

  it('derives blocked in ls output', async () => {
    const a = await orkJson(['create', 'feature', 'Blocker feat', '--status', 'active']);
    const b = await orkJson(['create', 'feature', 'Blocked feat', '--status', 'active']);
    await orkJson(['edge', 'add', a.id, 'blocks', b.id]);
    const shown = await orkJson(['show', b.id]);
    expect(shown.blocked).toBe(true);
    expect(shown.blockers).toEqual([a.id]);
    await orkJson(['status', a.id, 'done']);
    const after = await orkJson(['show', b.id]);
    expect(after.blocked).toBe(false);
  });

  it('body round-trips through stdin, against the version it read', async () => {
    const doc = await orkJson(['create', 'doc', 'Design notes']);
    // A creation's body is not a replacement and needs no precondition, so the
    // version to save against comes from reading the node that creation made.
    const read = await orkJson(['body', doc.id]);
    expect(read.bodyVersion).toMatch(/^body-v1:[0-9a-f]{64}$/);
    await orkJson(['body', doc.id, '--stdin', '--expect-body-version', read.bodyVersion], {
      input: '# Notes\n\nContent here.\n',
    });
    const printed = await ork(['body', doc.id]);
    // The display newline the plain read adds is not part of the body: the
    // stored text ends at 'here.' and the version says so.
    expect(printed.stdout).toBe('# Notes\n\nContent here.\n');
    const after = await orkJson(['body', doc.id]);
    expect(after.body).toBe('# Notes\n\nContent here.');
    expect(after.bodyVersion).not.toBe(read.bodyVersion);
  });

  it('session close refuses blank and thin summaries', async () => {
    const feature = await orkJson(['create', 'feature', 'Session target', '--status', 'active']);
    const blank = await ork(['session', 'close', '--node', feature.id, '--stdin'], { input: '  \n' });
    expect(blank.code).toBe(1);
    expect(blank.stderr).toMatch(/summary is required/);

    const thin = await ork(['session', 'close', '--node', feature.id, '--stdin'], { input: 'did stuff' });
    expect(thin.code).toBe(1);
    expect(thin.stderr).toMatch(/too thin/);

    const summary =
      '## What changed\n- built the thing end to end\n## Decisions made\n- kept it simple\n## Open questions\n- none\n## Links\n- Commits: abc123\n';
    const closed = await orkJson(['session', 'close', '--node', feature.id, '--stdin'], {
      input: summary,
    });
    expect(closed.type).toBe('session');
    expect(closed.parent).toBe(feature.id);
    // The session type declares exactly one status and the record is born at
    // it — read from config, never a literal the CLI carries of its own.
    expect(closed.status).toBe('closed');
    expect(closed.category).toBe('done');
  });

  /**
   * The review finding, run as written: the canvas renders session records
   * read-only, and the CLI used to walk straight past that and rewrite one.
   */
  it('refuses to rewrite a session record from the CLI', async () => {
    const feature = await orkJson(['create', 'feature', 'Audited work', '--status', 'active']);
    const summary =
      '## What changed\n- shipped the audited thing\n## Decisions made\n- none worth recording\n## Open questions\n- none\n## Links\n- Commits: def456\n';
    const record = await orkJson(['session', 'close', '--node', feature.id, '--stdin'], {
      input: summary,
    });

    const at = (await orkJson(['body', record.id])).bodyVersion;
    const forged = await ork([
      'body',
      record.id,
      '--text',
      'rewrote the audit record',
      '--expect-body-version',
      at,
    ]);
    expect(forged.code).toBe(1);
    expect(forged.stderr).toMatch(/app-authored/);

    const retitled = await ork(['retitle', record.id, 'never happened']);
    expect(retitled.code).toBe(1);
    const retyped = await ork(['retype', record.id, 'doc']);
    expect(retyped.code).toBe(1);

    // The record still reads back as the app wrote it.
    expect((await ork(['body', record.id])).stdout).toContain('shipped the audited thing');
    // Archiving it is triage, not a rewrite: the flag moves, the record of what
    // happened does not.
    const archived = await orkJson(['archive', record.id]);
    expect(archived.archived).toBe(true);
    expect(archived.status).toBe('closed');
  });

  it('decision freeze surfaces through the CLI', async () => {
    const dec = await orkJson(['create', 'decision', 'Lock the stack', '--status', 'deciding']);
    await orkJson(['status', dec.id, 'ruled']);
    const edit = await ork(['retitle', dec.id, 'rewrite']);
    expect(edit.code).toBe(1);
    expect(edit.stderr).toMatch(/frozen/);
  });

  it('refuses a status the node type does not declare, and names the legal set', async () => {
    const doc = await orkJson(['create', 'doc', 'Typo target']);
    const typo = await ork(['status', doc.id, 'activ']);
    expect(typo.code).toBe(1);
    // The error is the whole point: a rejected user needs the vocabulary, not
    // just a refusal, because the vocabulary is per type and they cannot guess.
    expect(typo.stderr).toMatch(/planned \| draft \| living \| filed \| retired/);
    expect(typo.stderr).toMatch(/doc/);
    // A work word is legal on a feature and illegal on a doc — that asymmetry
    // is the model, so both halves are pinned.
    expect((await ork(['status', doc.id, 'done'])).code).toBe(1);
    const feature = await orkJson(['create', 'feature', 'Work word target']);
    expect((await orkJson(['status', feature.id, 'done'])).status).toBe('done');
    expect((await ork(['status', feature.id, 'living'])).code).toBe(1);

    // And the status the type does declare still lands.
    expect((await orkJson(['status', doc.id, 'living'])).status).toBe('living');
  });

  it('errors are JSON on --json', async () => {
    const result = await ork(['show', 'zzz-nope', '--json']);
    expect(result.code).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.error.code).toBe('ORK_NOT_FOUND');
  });

  it('write-skill --print emits the skill file', async () => {
    const result = await ork(['write-skill', '--print']);
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(/^---\nname: ork\n/);
    expect(result.stdout).toMatch(/session close/);
  });

  it('write-skill --flavor mcp --print emits a skill in tool calls, from the live taxonomy', async () => {
    const result = await ork(['write-skill', '--flavor', 'mcp', '--print', 'ork-implement']);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toMatch(/^---\nname: ork-implement\n/);
    expect(result.stdout).toContain('## Preconditions and receipts');
    expect(result.stdout).toContain('ork_closeout {');
    expect(result.stdout).not.toMatch(/(^|`)ork\s+[a-z-]/m);
  });

  it('write-skill --flavor mcp renders no diagram skill, and an unknown flavour refuses', async () => {
    const mcp = await ork(['write-skill', '--flavor', 'mcp', '--print', 'diagram-design']);
    expect(mcp.code).toBe(1);
    expect(mcp.stderr + mcp.stdout).toMatch(/generated here: ork, ork-wayfinder, ork-interview, ork-spec, ork-tickets, ork-implement/);
    const bogus = await ork(['write-skill', '--flavor', 'bogus', '--print']);
    expect(bogus.code).toBe(1);
    expect(bogus.stderr + bogus.stdout).toMatch(/unknown --flavor 'bogus'/);
  });
});

describe('ork meta', () => {
  it('keeps a value a number only when the number prints back the same', async () => {
    const node = await orkJson(['create', 'doc', 'Meta typing']);
    const set = await orkJson([
      'meta',
      node.id,
      'issue=911992547409934871',
      'ticket=007',
      'count=12',
      'negative=-3',
      'minuszero=-0',
      'exponent=1e3',
      'done=true',
      'label=hello',
    ]);
    // The digits are an id, not an arithmetic quantity: as a float it would
    // have been stored as 911992547409934800.
    expect(set.meta.issue).toBe('911992547409934871');
    expect(set.meta.ticket).toBe('007');
    expect(set.meta.count).toBe(12);
    expect(set.meta.negative).toBe(-3);
    expect(set.meta.minuszero).toBe('-0');
    expect(set.meta.exponent).toBe('1e3');
    expect(set.meta.done).toBe(true);
    expect(set.meta.label).toBe('hello');

    // And the file on disk agrees with what the command reported.
    const onDisk = await orkJson(['show', node.id]);
    expect(onDisk.meta).toEqual(set.meta);
  });

  it('refuses prototype keys instead of dropping them silently', async () => {
    const node = await orkJson(['create', 'doc', 'Meta proto']);
    for (const key of ['__proto__', 'constructor', 'prototype']) {
      const result = await ork(['meta', node.id, `${key}=5`]);
      expect(result.code, key).toBe(1);
      expect(result.stderr, key).toMatch(/is not allowed/);
    }
    expect((await orkJson(['show', node.id])).meta).toEqual({});

    const created = await ork(['create', 'doc', 'Meta proto create', '--meta', '__proto__=5']);
    expect(created.code).toBe(1);
    expect(created.stderr).toMatch(/is not allowed/);
  });

  it('still deletes a key on an empty value', async () => {
    const node = await orkJson(['create', 'doc', 'Meta delete']);
    await orkJson(['meta', node.id, 'temp=1']);
    const cleared = await orkJson(['meta', node.id, 'temp=']);
    expect(cleared.meta.temp).toBeUndefined();
  });

  it('refuses the two protected claim fields, in both directions', async () => {
    const node = await orkJson(['create', 'feature', 'Meta claim']);
    const held = await orkJson(['claim', node.id, '--owner', 'warboss']);
    for (const pair of ['claimed=someone', 'claimed=', 'claimToken=forged', 'claimToken=']) {
      const result = await ork(['meta', node.id, pair, '--json']);
      expect(result.code, pair).toBe(1);
      expect(JSON.parse(result.stdout).error.code, pair).toBe('ORK_VALIDATION');
      expect(JSON.parse(result.stdout).error.message, pair).toMatch(/protected claim field/);
    }
    // Nothing moved: the claim is still the one that was taken.
    const read = await orkJson(['claim', node.id]);
    expect(read.owner).toBe('warboss');
    expect(read.token).toBe(held.token);

    // Nor can a node be born holding one.
    const born = await ork(['create', 'feature', 'Born claimed', '--meta', 'claimed=warboss']);
    expect(born.code).toBe(1);
    expect(born.stderr).toMatch(/protected claim field/);
  });
});

/**
 * `ork body` at the CLI boundary (`01M21W85DD`) — the contracts the
 * specification names: `body REF --json` answers with body and version, and
 * `body REF --stdin --expect-body-version VERSION` replaces.
 */
describe('ork body and its precondition', () => {
  it('answers with body and bodyVersion together under --json', async () => {
    const node = await orkJson(['create', 'doc', 'Versioned', '--body', 'the text']);
    const read = await orkJson(['body', node.id]);
    expect(read.id).toBe(node.id);
    expect(read.body).toBe('the text');
    expect(read.bodyVersion).toMatch(/^body-v1:[0-9a-f]{64}$/);
    // One read, not two: the version and the text it names arrive together,
    // so a caller preparing an edit cannot straddle somebody else's commit.
    expect(Object.keys(read)).toEqual(['id', 'body', 'bodyVersion']);
  });

  it('keeps the plain read textual, and its display newline out of the version', async () => {
    const node = await orkJson(['create', 'doc', 'Displayed', '--body', 'one line']);
    const printed = await ork(['body', node.id]);
    expect(printed.code).toBe(0);
    // The newline is the terminal's, not the body's.
    expect(printed.stdout).toBe('one line\n');
    expect((await orkJson(['body', node.id])).body).toBe('one line');
  });

  it('refuses a replacement that names no version, and writes nothing', async () => {
    const node = await orkJson(['create', 'doc', 'Unconditional', '--body', 'untouched']);
    const refused = await ork(['body', node.id, '--text', 'over the top', '--json']);
    expect(refused.code).toBe(1);
    const failure = JSON.parse(refused.stdout);
    expect(failure.error.code).toBe('ORK_PRECONDITION_REQUIRED');
    expect(failure.error.message).toContain('--expect-body-version');
    expect((await orkJson(['body', node.id])).body).toBe('untouched');
  });

  it('refuses a stale replacement with the current body and version in JSON', async () => {
    const node = await orkJson(['create', 'doc', 'Contested body', '--body', 'the original']);
    const base = (await orkJson(['body', node.id])).bodyVersion;
    await orkJson(['body', node.id, '--text', 'theirs', '--expect-body-version', base]);

    const refused = await ork([
      'body',
      node.id,
      '--text',
      'mine',
      '--expect-body-version',
      base,
      '--json',
    ]);
    expect(refused.code).toBe(1);
    const failure = JSON.parse(refused.stdout);
    expect(failure.error.code).toBe('ORK_BODY_CONFLICT');
    // The refusal hands back what it protected, so the caller can act on it.
    expect(failure.body).toBe('theirs');
    expect(failure.expected).toBe(base);
    expect(failure.bodyVersion).not.toBe(base);

    // And that version is the one a redone edit saves against.
    await orkJson([
      'body',
      node.id,
      '--text',
      'theirs and mine',
      '--expect-body-version',
      failure.bodyVersion,
    ]);
    expect((await orkJson(['body', node.id])).body).toBe('theirs and mine');
  });

  it('does not read the version for you: the flag is a read, not a fetch', async () => {
    // The whole point. `ork body <ref>` has the node in hand one line before
    // the write, and must not use it as its own precondition.
    const node = await orkJson(['create', 'doc', 'No self-service', '--body', 'a']);
    const refused = await ork(['body', node.id, '--text', 'b', '--json']);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe('ORK_PRECONDITION_REQUIRED');
  });

  it('refuses --expect-body-version on a read, which has nothing to precondition', async () => {
    const node = await orkJson(['create', 'doc', 'Read only', '--body', 'a']);
    const at = (await orkJson(['body', node.id])).bodyVersion;
    const refused = await ork(['body', node.id, '--expect-body-version', at, '--json']);
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).error.code).toBe('ORK_VALIDATION');
  });

  it('creation needs no precondition, and its body is where the first version comes from', async () => {
    // "Creation's initial body is not a replacement and needs no precondition."
    const node = await orkJson(['create', 'doc', 'Born with a body', '--body', 'as written']);
    // The version the first replacement names comes from reading it back —
    // creation answers with the node, not with its body.
    const read = await orkJson(['body', node.id]);
    expect(read.body).toBe('as written');
    expect(read.bodyVersion).toMatch(/^body-v1:[0-9a-f]{64}$/);
    await orkJson(['body', node.id, '--text', 'revised', '--expect-body-version', read.bodyVersion]);
    expect((await orkJson(['body', node.id])).body).toBe('revised');
  });
});

/**
 * `ork claim` and `ork release` at the CLI boundary (`01M21W853G`) — the
 * contracts the specification names: `claim REF --owner LABEL`,
 * `claim REF --json` for inspection, `release REF --token TOKEN`, and
 * `release REF --force`.
 */
describe('ork claim / ork release', () => {
  it('prints the full node ID, owner and token, in prose and in JSON', async () => {
    const node = await orkJson(['create', 'feature', 'Claimable']);

    const printed = await ork(['claim', node.id, '--owner', 'warboss']);
    expect(printed.code).toBe(0);
    expect(printed.stdout).toContain('claimed by warboss');
    // The *full* ID, not the ten-character short form the first line carries.
    expect(printed.stdout).toContain(node.id);
    const token = /token\s+([0-9a-f]{64})/.exec(printed.stdout)?.[1];
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const read = await orkJson(['claim', node.id]);
    expect(read).toMatchObject({ id: node.id, claimed: true, owner: 'warboss', token });
    expect(read.node.meta).toMatchObject({ claimed: 'warboss', claimToken: token });
  });

  it('conflicts with an ORK_CLAIM_CONFLICT that names the owner', async () => {
    const node = await orkJson(['create', 'feature', 'Contested']);
    await orkJson(['claim', node.id, '--owner', 'warboss']);

    const again = await ork(['claim', node.id, '--owner', 'nob', '--json']);
    expect(again.code).toBe(1);
    const failure = JSON.parse(again.stdout);
    expect(failure.error.code).toBe('ORK_CLAIM_CONFLICT');
    expect(failure.owner).toBe('warboss');

    // The same label is not a way back in, so the re-claim idiom is gone.
    const same = await ork(['claim', node.id, '--owner', 'warboss', '--json']);
    expect(same.code).toBe(1);
    expect(JSON.parse(same.stdout).error.code).toBe('ORK_CLAIM_CONFLICT');
  });

  it('inspects a node nothing holds without claiming it', async () => {
    const node = await orkJson(['create', 'feature', 'Unheld']);
    const read = await orkJson(['claim', node.id]);
    expect(read).toMatchObject({ id: node.id, claimed: false, owner: null, token: null });
    expect((await ork(['claim', node.id])).stdout).toContain('unclaimed');
  });

  it('releases with the current token and refuses a stale or absent one', async () => {
    const node = await orkJson(['create', 'feature', 'Released']);
    const held = await orkJson(['claim', node.id, '--owner', 'warboss']);

    const wrong = await ork(['release', node.id, '--token', 'f'.repeat(64), '--json']);
    expect(wrong.code).toBe(1);
    expect(JSON.parse(wrong.stdout).error.code).toBe('ORK_CLAIM_TOKEN_MISMATCH');
    expect((await orkJson(['claim', node.id])).token).toBe(held.token);

    // Neither flag is a usage the CLI guesses at: it says how to read the
    // token rather than reading it itself, because reading-then-releasing is
    // exactly the unconditional write the token exists to prevent.
    const bare = await ork(['release', node.id, '--json']);
    expect(bare.code).toBe(1);
    expect(JSON.parse(bare.stdout).error.message).toMatch(/ork claim <ref> --json/);
    const both = await ork(['release', node.id, '--force', '--token', held.token, '--json']);
    expect(both.code).toBe(1);
    expect(JSON.parse(both.stdout).error.message).toMatch(/do not pass --token/);

    const given = await orkJson(['release', node.id, '--token', held.token]);
    expect(given).toMatchObject({ id: node.id, released: true, owner: 'warboss', forced: false });
    expect(given.node.meta.claimed).toBeUndefined();
    expect(given.node.meta.claimToken).toBeUndefined();
  });

  it('force-releases under its own name, and never under release --token', async () => {
    const node = await orkJson(['create', 'feature', 'Forced']);
    await orkJson(['claim', node.id, '--owner', 'a session that went away']);

    const broken = await ork(['release', node.id, '--force']);
    expect(broken.code).toBe(0);
    expect(broken.stdout).toContain('forced');
    expect((await orkJson(['claim', node.id])).claimed).toBe(false);

    const json = await orkJson(['release', node.id, '--force']);
    expect(json).toMatchObject({ released: true, owner: null, forced: true });
  });
});

describe('ork ls --tree', () => {
  it('gives --json the same subtree it prints, three levels down', async () => {
    const root = await orkJson(['create', 'group', 'Tree root']);
    const child = await orkJson(['create', 'feature', 'Tree child', '--parent', root.id]);
    const grandchild = await orkJson(['create', 'doc', 'Tree grandchild', '--parent', child.id]);

    const shallow = await orkJson(['ls', root.id]);
    expect(shallow.nodes.map((n: any) => n.id)).toEqual([child.id]);

    const deep = await orkJson(['ls', root.id, '--tree']);
    expect(deep.nodes.map((n: any) => n.id)).toEqual([child.id, grandchild.id]);

    // The human listing is the reference: same flags, same nodes, same order.
    const printed = await ork(['ls', root.id, '--tree']);
    const ids = printed.stdout
      .trimEnd()
      .split('\n')
      .map((line) => line.trim().split(/\s+/)[0]);
    expect(ids).toEqual(deep.nodes.map((n: any) => n.id.slice(0, 10).toLowerCase()));
  });

  it('applies filters to the whole subtree, in both modes', async () => {
    const root = await orkJson(['create', 'group', 'Filtered root']);
    const child = await orkJson(['create', 'feature', 'Filtered child', '--parent', root.id]);
    const gone = await orkJson(['create', 'doc', 'Filtered grandchild', '--parent', child.id]);
    await orkJson(['archive', gone.id]);

    const hidden = await orkJson(['ls', root.id, '--tree']);
    expect(hidden.nodes.map((n: any) => n.id)).toEqual([child.id]);
    const shown = await orkJson(['ls', root.id, '--tree', '--all']);
    expect(shown.nodes.map((n: any) => n.id)).toEqual([child.id, gone.id]);
    expect((await ork(['ls', root.id, '--tree'])).stdout).not.toContain('Filtered grandchild');
  });
});

describe('ork bind --pr', () => {
  it('refuses anything that is not a PR number, leaving the binding alone', async () => {
    const node = await orkJson(['create', 'feature', 'PR bound', '--pr', '12']);
    expect(node.bindings.pr).toBe(12);

    for (const bad of ['14x', '0x10', '1e3', '-3', '0', ' 12', '911992547409934871']) {
      const result = await ork(['bind', node.id, '--pr', bad]);
      expect(result.code, bad).toBe(1);
      expect(result.stderr, bad).toMatch(/--pr expects a positive PR number/);
      // The silent-delete repro: a rejected --pr must not touch the binding.
      expect((await orkJson(['show', node.id])).bindings.pr, bad).toBe(12);
    }

    const cleared = await orkJson(['bind', node.id, '--pr', 'none']);
    expect(cleared.bindings.pr).toBeUndefined();
    const reset = await orkJson(['bind', node.id, '--pr', '14']);
    expect(reset.bindings.pr).toBe(14);
  });

  it('reports the refusal as JSON under --json', async () => {
    const node = await orkJson(['create', 'feature', 'PR bound json']);
    const result = await ork(['bind', node.id, '--pr', '14x', '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_VALIDATION');
  });

  it('refuses before a transport is chosen, so both transports agree', async () => {
    // ORK_SOCKET naming a socket nothing serves is a hard error the moment the
    // CLI opens a client. Seeing the --pr message instead is the proof that the
    // value was rejected before either transport had a chance to interpret it —
    // the daemon read NaN off the wire as null and deleted the binding.
    const dead = join(tmpdir(), 'ork-no-such-daemon.sock');
    const node = await orkJson(['create', 'feature', 'PR transport check', '--pr', '9']);
    const result = await ork(['bind', node.id, '--pr', '14x'], { env: { ORK_SOCKET: dead } });
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/--pr expects a positive PR number/);
    expect(result.stderr).not.toMatch(/no daemon answered/);
    expect((await orkJson(['show', node.id])).bindings.pr).toBe(9);
  });

  it('applies the same gate to create --pr', async () => {
    const result = await ork(['create', 'feature', 'Never created', '--pr', '14x']);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/--pr expects a positive PR number/);
    expect((await orkJson(['search', 'Never created'])).count).toBe(0);
  });
});

describe('ork export', () => {
  it('emits the whole graph as one JSON document', async () => {
    const node = await orkJson(['create', 'doc', 'Exported doc', '--body', 'export me']);
    const dump = await orkJson(['export']);
    expect(dump.format).toBe(1);
    expect(dump.branch).toBe('orchestrator');
    expect(dump.config.edgeTypes).toContain('supersedes');
    expect(dump.problems).toEqual([]);
    const exported = dump.nodes.find((n: any) => n.id === node.id);
    // Bodies come back canonical (`01M21W85DD`): the serializer's terminal
    // newline is the file's, not the body's, and a version is taken over this.
    expect(exported.body).toBe('export me');
    expect(exported.blocked).toBe(false);
  });

  it('is JSON with or without --json, and keeps archived nodes', async () => {
    const doomed = await orkJson(['create', 'doc', 'Archived export target']);
    await orkJson(['archive', doomed.id]);
    const bare = await ork(['export']);
    expect(bare.code).toBe(0);
    const dump = JSON.parse(bare.stdout);
    expect(bare.stdout).toBe((await ork(['export', '--json'])).stdout);
    const archived = dump.nodes.find((n: any) => n.id === doomed.id);
    // Export is the whole graph, hidden nodes included — and the hidden one
    // still says what it was, because archiving no longer overwrites that.
    expect(archived.archived).toBe(true);
    expect(archived.status).toBe('planned');
  });

  it('reports failure as JSON on stdout, exit 1', async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), 'ork-noexport-'));
    await execFileP('git', ['init'], { cwd: elsewhere });
    const result = await ork(['export'], { cwd: elsewhere });
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_NOT_INITIALIZED');
    await rm(elsewhere, { recursive: true, force: true });
  });
});

describe('ork search', () => {
  it('matches titles and bodies case-insensitively, with an excerpt', async () => {
    const titled = await orkJson(['create', 'doc', 'Zorblat protocol']);
    const bodied = await orkJson([
      'create',
      'research',
      'Unrelated title',
      '--body',
      'The zorblat handshake is the interesting part of this note.',
    ]);
    const found = await orkJson(['search', 'ZORBLAT']);
    expect(found.query).toBe('ZORBLAT');
    expect(found.count).toBe(2);
    const byId = Object.fromEntries(found.results.map((r: any) => [r.id, r]));
    expect(byId[titled.id].matched).toEqual(['title']);
    expect(byId[titled.id].excerpt).toBeNull();
    expect(byId[bodied.id].matched).toEqual(['body']);
    expect(byId[bodied.id].excerpt).toContain('zorblat handshake');
  });

  /**
   * The id is the handle people already have — pasted out of a log, a ticket
   * or a close-out — so it has to be findable by the string they are holding.
   * A substring rather than the resolution `ork show <ref>` does: a prefix
   * two nodes share keeps both, which is the question search asks.
   */
  it('matches ids, whole and by prefix, case-insensitively', async () => {
    const target = await orkJson(['create', 'doc', 'Nothing like an identifier']);
    const whole = await orkJson(['search', target.id.toLowerCase()]);
    const hit = whole.results.find((r: any) => r.id === target.id);
    // Neither the title nor the (empty) body holds the id, so this is the new
    // field on its own — and there is no body match to excerpt.
    expect(hit.matched).toEqual(['id']);
    expect(hit.excerpt).toBeNull();

    const prefix = target.id.slice(0, 12).toLowerCase();
    const byPrefix = await orkJson(['search', prefix]);
    expect(byPrefix.results.find((r: any) => r.id === target.id).matched).toEqual(['id']);

    // Human output is the same listing as any other hit.
    const human = await ork(['search', target.id.toLowerCase()]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('Nothing like an identifier');
  });

  it('hides archived unless --all, and filters by type', async () => {
    const gone = await orkJson(['create', 'doc', 'Quixlefarb retired']);
    await orkJson(['create', 'feature', 'Quixlefarb live']);
    await orkJson(['archive', gone.id]);
    expect((await orkJson(['search', 'quixlefarb'])).count).toBe(1);
    expect((await orkJson(['search', 'quixlefarb', '--all'])).count).toBe(2);
    const typed = await orkJson(['search', 'quixlefarb', '--all', '--type', 'doc']);
    expect(typed.results.map((r: any) => r.id)).toEqual([gone.id]);
  });

  it('says so when nothing matches, and refuses an empty query', async () => {
    const human = await ork(['search', 'nothingmatchesthis']);
    expect(human.code).toBe(0);
    expect(human.stdout).toBe('(no matches)\n');
    expect((await orkJson(['search', 'nothingmatchesthis'])).count).toBe(0);

    const empty = await ork(['search', '   ']);
    expect(empty.code).toBe(1);
    expect(empty.stderr).toMatch(/non-empty query/);
  });
});

describe('ork backlinks', () => {
  it('lists every edge pointing at a node, archived sources included', async () => {
    const target = await orkJson(['create', 'feature', 'Backlink target']);
    const source = await orkJson(['create', 'decision', 'Backlink source']);
    const retired = await orkJson(['create', 'doc', 'Retired referrer']);
    await orkJson(['edge', 'add', source.id, 'implements', target.id]);
    await orkJson(['edge', 'add', source.id, 'relates', target.id]);
    await orkJson(['edge', 'add', retired.id, 'relates', target.id]);
    await orkJson(['archive', retired.id]);

    const result = await orkJson(['backlinks', target.id]);
    expect(result.id).toBe(target.id);
    expect(result.count).toBe(3);
    expect(result.backlinks.map((b: any) => [b.id, b.edgeType])).toEqual([
      [source.id, 'implements'],
      [source.id, 'relates'],
      [retired.id, 'relates'],
    ]);
    expect(result.backlinks[2].archived).toBe(true);
    expect(result.backlinks[2].status).toBe('planned');

    const human = await ork(['backlinks', target.id]);
    expect(human.stdout).toMatch(/←implements {2}\w+ {2}proposed/);
    // The archived referrer is listed, and says so where the status column no
    // longer can.
    expect(human.stdout).toMatch(/Retired referrer {2}\[📦 archived\]/);
  });

  it('is empty for an unreferenced node and errors on an unknown ref', async () => {
    const lonely = await orkJson(['create', 'doc', 'Nobody points here']);
    expect((await orkJson(['backlinks', lonely.id])).count).toBe(0);
    expect((await ork(['backlinks', lonely.id])).stdout).toBe('(none)\n');

    const missing = await ork(['backlinks', 'zzz-nope', '--json']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout).error.code).toBe('ORK_NOT_FOUND');
  });
});

describe('ork prompt', () => {
  it('prints a seeded template verbatim, so a map body can start from one', async () => {
    const printed = await ork(['prompt', 'wayfinder-map.md']);
    expect(printed.code).toBe(0);
    expect(printed.stdout).toMatch(/^## Destination/);
    for (const heading of ['## Notes', '## Not yet specified', '## Out of scope']) {
      expect(printed.stdout).toContain(heading);
    }
    expect(printed.stdout).not.toContain('## Decisions so far');

    const json = await orkJson(['prompt', 'wayfinder-map.md']);
    expect(json.name).toBe('wayfinder-map.md');
    expect(json.source).toBe('graph');
    expect(json.body).toBe(printed.stdout);
  });

  /**
   * Templates are seeded once, by `init`. Every repo initialized before this
   * template existed — the live one included — has no branch copy of it, so
   * without the fallback a shipped template is unreachable exactly where it is
   * needed. The note goes to stderr so `ork prompt … > map.md` stays clean.
   */
  it('falls back to the seed default when the branch has no copy', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-prompt-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const seeded = join(info.dataDir, 'prompts', 'wayfinder-map.md');
    const onBranch = await readFile(seeded, 'utf8');
    await rm(seeded);

    const result = await ork(['prompt', 'wayfinder-map.md'], { cwd: fresh });
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/built-in default/);
    expect(result.stdout).toBe(onBranch);
    const json = JSON.parse((await ork(['prompt', 'wayfinder-map.md', '--json'], { cwd: fresh })).stdout);
    expect(json.source).toBe('defaults');
    await rm(fresh, { recursive: true, force: true });
  });

  it('reports a template that is not there instead of printing nothing', async () => {
    const missing = await ork(['prompt', 'no-such-template.md', '--json']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout).error.code).toBe('ORK_NOT_FOUND');
  });
});

describe('ork frontier', () => {
  /**
   * One map carrying every case the frontier has to separate. Edges are wired
   * before any status moves, because a ruled `decision` is frozen and cannot
   * grow an edge afterwards.
   */
  let map: any;
  let ids: Record<string, string>;

  beforeAll(async () => {
    map = await orkJson(['create', 'group', 'Wayfinder map']);
    const ticket = async (title: string, args: string[] = []) =>
      orkJson(['create', 'decision', title, '--parent', map.id, ...args]);
    const child = async (type: string, title: string) =>
      orkJson(['create', type, title, '--parent', map.id]);

    const free = await ticket('Free ticket');
    const openGate = await ticket('Open gate');
    const waiting = await ticket('Waiting on open gate');
    const doneGate = await ticket('Done gate');
    const afterDone = await ticket('Unblocked by done gate');
    const archivedGate = await ticket('Archived gate');
    const afterArchived = await ticket('Unblocked by archived gate');
    const claimed = await ticket('Claimed ticket');
    const active = await ticket('Active ticket');
    const claimedBlocked = await ticket('Claimed but blocked');
    // The other three actionable types, each born at its own todo name.
    const feature = await child('feature', 'Feature ticket');
    const bug = await child('bug', 'Bug ticket');
    const spike = await child('spike', 'Spike ticket');
    // Todo-category, unblocked and unclaimed, and still not takeable: neither
    // type carries the actionable marker. Findings and scope are not tickets.
    const doc = await child('doc', 'Reference doc');
    const group = await child('group', 'Sub-scope');
    const dropped = await ticket('Dropped ticket');
    const archivedTodo = await ticket('Archived ticket');
    const sub = await orkJson(['create', 'decision', 'Sub ticket', '--parent', free.id]);

    // Claimed through acquisition, which is the only way there is: create
    // metadata cannot seed `claimed`, so a claimed fixture is a claim.
    await orkJson(['claim', claimed.id, '--owner', 'warboss']);

    await orkJson(['edge', 'add', openGate.id, 'blocks', waiting.id]);
    await orkJson(['edge', 'add', openGate.id, 'blocks', claimedBlocked.id]);
    await orkJson(['edge', 'add', doneGate.id, 'blocks', afterDone.id]);
    await orkJson(['edge', 'add', archivedGate.id, 'blocks', afterArchived.id]);

    const gateAt = (await orkJson(['body', doneGate.id])).bodyVersion;
    await orkJson([
      'body',
      doneGate.id,
      '--text',
      'resolved before freezing',
      '--expect-body-version',
      gateAt,
    ]);
    await orkJson(['status', doneGate.id, 'ruled']);
    await orkJson(['archive', archivedGate.id]);
    await orkJson(['status', active.id, 'deciding']);
    await orkJson(['status', claimedBlocked.id, 'deciding']);
    await orkJson(['status', dropped.id, 'moot']);
    // Archived while its status stays takeable — the flag alone must exclude it.
    await orkJson(['archive', archivedTodo.id]);

    ids = {
      free: free.id,
      openGate: openGate.id,
      waiting: waiting.id,
      afterDone: afterDone.id,
      afterArchived: afterArchived.id,
      claimed: claimed.id,
      active: active.id,
      claimedBlocked: claimedBlocked.id,
      feature: feature.id,
      bug: bug.id,
      spike: spike.id,
      doc: doc.id,
      group: group.id,
      dropped: dropped.id,
      archivedTodo: archivedTodo.id,
      sub: sub.id,
    };
  });

  it('takes an actionable type at a todo status, unblocked and unclaimed — and nothing else', async () => {
    const result = await orkJson(['frontier', map.id]);
    expect(result.map).toBe(map.id);
    expect(result.mode).toBe('frontier');
    // A blocker that is itself takeable stays on the frontier: `Open gate`.
    // All four actionable types appear, each at its own todo name.
    expect(result.nodes.map((n: any) => n.id)).toEqual([
      ids.free,
      ids.openGate,
      ids.afterDone,
      ids.afterArchived,
      ids.feature,
      ids.bug,
      ids.spike,
    ]);
    expect(result.count).toBe(7);
    expect(result.nodes.map((n: any) => n.type)).toContain('feature');
    expect(result.nodes.map((n: any) => n.type)).toContain('bug');
    expect(result.nodes.map((n: any) => n.type)).toContain('spike');
    expect(result.nodes.map((n: any) => n.type)).toContain('decision');
    // Whatever the name, every one of them is todo-category.
    expect(result.nodes.every((n: any) => n.category === 'todo')).toBe(true);

    // The exclusions, one disqualifier each: an open blocker blocks, a claim
    // reserves, a status past todo is no longer on offer, a non-actionable type
    // is never on offer, a dropped ticket is settled, and an archived one is
    // out of sight even though its status still says todo.
    const listed = result.nodes.map((n: any) => n.id);
    expect(listed).not.toContain(ids.waiting);
    expect(listed).not.toContain(ids.claimed);
    expect(listed).not.toContain(ids.active);
    expect(listed).not.toContain(ids.doc);
    expect(listed).not.toContain(ids.group);
    expect(listed).not.toContain(ids.dropped);
    expect(listed).not.toContain(ids.archivedTodo);
  });

  /**
   * The canvas bug this predicate exists to close, run from the CLI end: a
   * claim disqualifies on its own, with no status change behind it. Nothing
   * may infer "claimed" from "active" or the reverse.
   */
  it('excludes a claimed ticket whose status never moved', async () => {
    const claimed = await orkJson(['show', ids.claimed]);
    expect(claimed.status).toBe('proposed');
    expect(claimed.category).toBe('todo');
    expect(claimed.blocked).toBe(false);
    expect(claimed.archived).toBe(false);
    expect((await orkJson(['frontier', map.id])).nodes.map((n: any) => n.id)).not.toContain(
      ids.claimed,
    );
  });

  /**
   * Archiving is visibility, not a verdict, so the archived ticket still reads
   * as takeable work — and is still off the frontier until it is restored.
   */
  it('an archived ticket returns to the frontier when restored', async () => {
    const hidden = await orkJson(['show', ids.archivedTodo]);
    expect(hidden.archived).toBe(true);
    expect(hidden.category).toBe('todo');

    await orkJson(['restore', ids.archivedTodo]);
    expect((await orkJson(['frontier', map.id])).nodes.map((n: any) => n.id)).toContain(
      ids.archivedTodo,
    );
    await orkJson(['archive', ids.archivedTodo]);
    expect((await orkJson(['frontier', map.id])).nodes.map((n: any) => n.id)).not.toContain(
      ids.archivedTodo,
    );
  });

  it('a terminal or archived blocker stops blocking; one still in play does not', async () => {
    const ready = (await orkJson(['frontier', map.id])).nodes.map((n: any) => n.id);
    expect(ready).toContain(ids.afterDone);
    expect(ready).toContain(ids.afterArchived);
    expect(ready).not.toContain(ids.waiting);

    // Same graph, read the other way: `Waiting on open gate` is waiting on the
    // one gate still open, and the CLI says which.
    const blocked = await orkJson(['frontier', map.id, '--blocked']);
    expect(blocked.mode).toBe('blocked');
    expect(blocked.nodes.map((n: any) => n.id)).toEqual([ids.waiting, ids.claimedBlocked]);
    expect(blocked.nodes[0].blockers).toEqual([ids.openGate]);

    const human = await ork(['frontier', map.id, '--blocked']);
    expect(human.stdout).toContain(`blocked by ${ids.openGate.slice(0, 10).toLowerCase()}  Open gate`);
  });

  it('gives --json exactly the set it prints, with and without --tree', async () => {
    for (const args of [[], ['--tree'], ['--blocked'], ['--tree', '--blocked']]) {
      const label = args.join(' ') || '(bare)';
      const json = await orkJson(['frontier', map.id, ...args]);
      const printed = await ork(['frontier', map.id, ...args]);
      const listed = printed.stdout
        .trimEnd()
        .split('\n')
        .filter((line) => !line.startsWith(' '))
        .map((line) => line.split(/\s+/)[0]);
      expect(listed, label).toEqual(
        json.nodes.map((n: any) => n.id.slice(0, 10).toLowerCase()),
      );
    }
  });

  it('--tree reaches tickets a level down; the bare form does not', async () => {
    const shallow = await orkJson(['frontier', map.id]);
    expect(shallow.nodes.map((n: any) => n.id)).not.toContain(ids.sub);
    const deep = await orkJson(['frontier', map.id, '--tree']);
    expect(deep.nodes.map((n: any) => n.id)).toContain(ids.sub);
  });

  it('claiming removes a ticket from the frontier, releasing it puts it back', async () => {
    const before = await orkJson(['frontier', map.id]);
    expect(before.nodes.map((n: any) => n.id)).toContain(ids.free);

    const held = await orkJson(['claim', ids.free, '--owner', 'warboss']);
    const during = await orkJson(['frontier', map.id]);
    expect(during.nodes.map((n: any) => n.id)).not.toContain(ids.free);
    // A claim is a claim regardless of status: still `proposed`, still unblocked.
    expect((await orkJson(['show', ids.free])).status).toBe('proposed');

    await orkJson(['release', ids.free, '--token', held.token]);
    const after = await orkJson(['frontier', map.id]);
    expect(after.nodes.map((n: any) => n.id)).toContain(ids.free);
  });

  it('says (none) for an empty frontier and errors on an unknown map', async () => {
    const empty = await orkJson(['create', 'group', 'Nothing charted yet']);
    expect((await orkJson(['frontier', empty.id])).count).toBe(0);
    expect((await ork(['frontier', empty.id])).stdout).toBe('(none)\n');
    expect((await ork(['frontier', empty.id, '--blocked'])).stdout).toBe('(none)\n');

    const missing = await ork(['frontier', 'zzz-nope', '--json']);
    expect(missing.code).toBe(1);
    expect(JSON.parse(missing.stdout).error.code).toBe('ORK_NOT_FOUND');
  });
});

/** Run the CLI with the reader hanging up before the first write, as `| head` does. */
async function orkClosedStdout(args: string[]): Promise<{ code: number; stderr: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk));
    child.stdout.destroy();
    child.on('close', (code) => resolvePromise({ code: code ?? 0, stderr }));
  });
}

describe('pipe hangups', () => {
  it('exits quietly when the reader closes stdout', async () => {
    for (const args of [['export'], ['ls'], ['search', 'zorblat'], ['show', 'zorblat-protocol']]) {
      const label = args.join(' ');
      const result = await orkClosedStdout(args);
      expect(result.stderr, label).not.toMatch(/EPIPE/);
      expect(result.stderr, label).not.toMatch(/at .*\(node:/);
      expect(result.code, label).toBe(0);
    }
  });
});

describe('archived visibility', () => {
  it('--archived returns archived nodes without --all, for ls and search', async () => {
    const gone = await orkJson(['create', 'doc', 'Frobnicator by request']);
    await orkJson(['archive', gone.id]);
    const live = await orkJson(['create', 'doc', 'Frobnicator in service']);

    // Asking for the axis opens the gate on it: `--archived` would otherwise
    // filter to nodes it had already hidden and always answer nothing.
    const listed = await orkJson(['ls', '--archived']);
    expect(listed.nodes.map((n: any) => n.id)).toContain(gone.id);
    expect(listed.nodes.map((n: any) => n.id)).not.toContain(live.id);
    expect(listed.nodes.every((n: any) => n.archived === true)).toBe(true);

    const found = await orkJson(['search', 'frobnicator', '--archived']);
    expect(found.results.map((r: any) => r.id)).toEqual([gone.id]);

    // --all is the wider question — everything, hidden or not.
    const all = await orkJson(['search', 'frobnicator', '--all']);
    expect(all.results.map((r: any) => r.id)).toEqual([gone.id, live.id]);

    // Naming the axis is what opens the gate; the plain listing still hides it.
    expect((await orkJson(['ls'])).nodes.map((n: any) => n.id)).not.toContain(gone.id);
    expect((await orkJson(['search', 'frobnicator'])).count).toBe(1);
  });

  /**
   * `--status archived` was how you asked for hidden nodes before archiving
   * became a flag. The word is not a status any more, and answering nothing to
   * the gesture everyone has muscle memory for would be the worst of both — so
   * it is refused, pointing at the flag that replaced it.
   */
  it('refuses --status archived and names the flag that replaced it', async () => {
    for (const args of [
      ['ls', '--status', 'archived'],
      ['search', 'frobnicator', '--status', 'archived'],
    ]) {
      const result = await ork(args);
      expect(result.code, args.join(' ')).toBe(1);
      expect(result.stderr, args.join(' ')).toMatch(/is not a status/);
      expect(result.stderr, args.join(' ')).toMatch(/--archived/);
    }
    // And as JSON, on the same channel every other refusal uses.
    const json = await ork(['ls', '--status', 'archived', '--json']);
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout).error.code).toBe('ORK_VALIDATION');
  });

  /**
   * The cross-type question the category layer exists for: "everything
   * unfinished" has to answer over a graph whose types share no status names.
   */
  it('--category filters by the fixed layer, across vocabularies', async () => {
    const scope = await orkJson(['create', 'group', 'Category scope']);
    const kid = async (type: string, title: string, status?: string) =>
      orkJson(['create', type, title, '--parent', scope.id, ...(status ? ['--status', status] : [])]);

    const planned = await kid('doc', 'Doc not started');
    const draft = await kid('doc', 'Doc underway', 'draft');
    const filed = await kid('doc', 'Doc finished', 'filed');
    const retired = await kid('doc', 'Doc abandoned', 'retired');
    const todo = await kid('feature', 'Feature not started');
    const proposed = await kid('decision', 'Decision not started');

    // Three types, three vocabularies, one answer.
    const open = await orkJson(['ls', scope.id, '--category', 'todo']);
    expect(open.nodes.map((n: any) => n.id)).toEqual([planned.id, todo.id, proposed.id]);
    expect(open.nodes.map((n: any) => n.status)).toEqual(['planned', 'todo', 'proposed']);

    expect((await orkJson(['ls', scope.id, '--category', 'active'])).nodes.map((n: any) => n.id))
      .toEqual([draft.id]);
    expect((await orkJson(['ls', scope.id, '--category', 'done'])).nodes.map((n: any) => n.id))
      .toEqual([filed.id]);
    expect((await orkJson(['ls', scope.id, '--category', 'dropped'])).nodes.map((n: any) => n.id))
      .toEqual([retired.id]);

    // It joins --status rather than replacing it, and joins --type too.
    expect(
      (await orkJson(['ls', scope.id, '--category', 'todo', '--type', 'doc'])).nodes.map(
        (n: any) => n.id,
      ),
    ).toEqual([planned.id]);
    expect(
      (await orkJson(['ls', scope.id, '--category', 'todo', '--status', 'planned'])).nodes.map(
        (n: any) => n.id,
      ),
    ).toEqual([planned.id]);
    // A status and a category that disagree select nothing rather than either.
    expect(
      (await orkJson(['ls', scope.id, '--category', 'done', '--status', 'planned'])).nodes,
    ).toEqual([]);

    // Archived is still its own axis: hidden from a category listing unless asked.
    await orkJson(['archive', retired.id]);
    expect((await orkJson(['ls', scope.id, '--category', 'dropped'])).nodes).toEqual([]);
    expect(
      (await orkJson(['ls', scope.id, '--category', 'dropped', '--all'])).nodes.map((n: any) => n.id),
    ).toEqual([retired.id]);
    expect(
      (await orkJson(['ls', scope.id, '--category', 'dropped', '--archived'])).nodes.map(
        (n: any) => n.id,
      ),
    ).toEqual([retired.id]);

    // The category set is closed, so a name outside it is a typo, not an
    // empty answer.
    const typo = await ork(['ls', scope.id, '--category', 'todoo']);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toMatch(/--category expects one of todo \| active \| done \| dropped/);
  });

  it('restore reverses archive, and both states show in JSON', async () => {
    const node = await orkJson(['create', 'feature', 'Round trip', '--status', 'active']);
    expect(node.archived).toBe(false);

    const archived = await orkJson(['archive', node.id]);
    expect(archived.archived).toBe(true);
    // The status is what the archive verb must not touch — that is the whole
    // reason the axis was split off it.
    expect(archived.status).toBe('active');
    expect(archived.category).toBe('active');
    expect((await orkJson(['ls'])).nodes.map((n: any) => n.id)).not.toContain(node.id);

    const restored = await orkJson(['restore', node.id]);
    expect(restored.archived).toBe(false);
    expect(restored.status).toBe('active');
    expect((await orkJson(['ls'])).nodes.map((n: any) => n.id)).toContain(node.id);

    // Restoring something that was never archived is a no-op, not an error.
    expect((await orkJson(['restore', node.id])).archived).toBe(false);
  });
});

describe('hidden-by-default visibility', () => {
  /** A feature with one session record under it — the seed taxonomy's one
   *  hiddenByDefault type, produced the only way it can be. */
  async function closedFeature(title: string, marker: string) {
    const feature = await orkJson(['create', 'feature', title, '--status', 'active']);
    const summary = `## What changed\n- built the ${marker} slice end to end\n## Decisions made\n- kept it simple\n## Open questions\n- none\n## Links\n- Commits: abc123\n`;
    const record = await orkJson(['session', 'close', '--node', feature.id, '--stdin'], {
      input: summary,
    });
    expect(record.type).toBe('session');
    return { feature, record };
  }

  it('ls leaves hidden types out by default, and says honestly what it hid', async () => {
    const { feature, record } = await closedFeature('Hidden listing target', 'quorvexal');

    // The default listing: the record is out, and the count says so — the
    // canvas's honesty rule on this surface. hiddenByDefault comes from the
    // live config, never a type list the CLI carries.
    const listed = await orkJson(['ls', feature.id]);
    expect(listed.nodes.map((n: any) => n.id)).not.toContain(record.id);
    expect(listed.hidden).toBe(1);
    const human = await ork(['ls', feature.id]);
    expect(human.code).toBe(0);
    expect(human.stdout).toMatch(/\(1 hidden — 1 session; --all shows everything\)/);

    // The reveal flag brings it back, and the count goes honest the other way.
    const revealed = await orkJson(['ls', feature.id, '--hidden']);
    expect(revealed.nodes.map((n: any) => n.id)).toContain(record.id);
    expect(revealed.hidden).toBe(0);
    expect((await ork(['ls', feature.id, '--hidden'])).stdout).not.toMatch(/hidden —/);

    // --all is the whole graph on both axes.
    expect((await orkJson(['ls', feature.id, '--all'])).nodes.map((n: any) => n.id)).toContain(
      record.id,
    );

    // Naming the type opens the gate it would filter on: `--type session`
    // answering nothing would be the --archived trap with a newer key.
    const typed = await orkJson(['ls', feature.id, '--type', 'session']);
    expect(typed.nodes.map((n: any) => n.id)).toEqual([record.id]);
    expect(typed.hidden).toBe(0);
  });

  it('applies to tree walks the same as direct children', async () => {
    const scope = await orkJson(['create', 'group', 'Hidden tree scope']);
    const feature = await orkJson([
      'create',
      'feature',
      'Hidden tree feature',
      '--parent',
      scope.id,
      '--status',
      'active',
    ]);
    const summary =
      '## What changed\n- walked the hidden tree\n## Decisions made\n- none\n## Open questions\n- none\n## Links\n- Commits: def456\n';
    const record = await orkJson(['session', 'close', '--node', feature.id, '--stdin'], {
      input: summary,
    });

    const walked = await orkJson(['ls', scope.id, '--tree']);
    expect(walked.nodes.map((n: any) => n.id)).toEqual([feature.id]);
    expect(walked.hidden).toBe(1);
    const revealed = await orkJson(['ls', scope.id, '--tree', '--hidden']);
    expect(revealed.nodes.map((n: any) => n.id)).toEqual([feature.id, record.id]);
  });

  it('always resolves a direct ref — hiding is a listing default, not a lock', async () => {
    const { record } = await closedFeature('Hidden ref target', 'ziphrenol');
    // By full id and by prefix, without any reveal flag anywhere.
    expect((await orkJson(['show', record.id])).id).toBe(record.id);
    expect((await orkJson(['show', record.id.slice(0, 12)])).id).toBe(record.id);
    const human = await ork(['show', record.id]);
    expect(human.code).toBe(0);
    expect(human.stdout).toContain('session');
  });

  it('search stays full-visibility: an explicit query is not a default listing', async () => {
    const { record } = await closedFeature('Hidden search target', 'xylovantic');
    const found = await orkJson(['search', 'xylovantic']);
    expect(found.results.map((r: any) => r.id)).toContain(record.id);
  });

  it('attributes an archived hidden-type node to the archived axis', async () => {
    const { feature, record } = await closedFeature('Hidden archive target', 'wubbleforth');
    await orkJson(['archive', record.id]);
    // Both axes hide it; archived claims the why, because it would be hidden
    // even if the type were not. And --hidden alone no longer reveals it —
    // the archived axis still holds until --all (or --archived) opens it.
    const human = await ork(['ls', feature.id]);
    expect(human.stdout).toMatch(/\(1 hidden — 1 archived; --all shows everything\)/);
    expect(
      (await orkJson(['ls', feature.id, '--hidden'])).nodes.map((n: any) => n.id),
    ).not.toContain(record.id);
    expect((await orkJson(['ls', feature.id, '--all'])).nodes.map((n: any) => n.id)).toContain(
      record.id,
    );
  });
});

describe('ork write-skill', () => {
  it('renders the taxonomy from live config, not a hardcoded copy', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-skill-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);

    const before = await ork(['write-skill', '--print'], { cwd: fresh });
    expect(before.stdout).toContain('- `feature` — bindings: pr, branch; gets a git worktree');
    expect(before.stdout).toContain('- `session` — app-generated; never create by hand');
    // Statuses are per type, so the skill lists them per type — the vocabulary
    // an agent is told to use is the one this repo's config declares.
    expect(before.stdout).toContain('- `decision`: `proposed` | `deciding` | `ruled` | `moot`');
    expect(before.stdout).toContain('- `session`: `closed`');
    // The synthetic control has to be a type the seed taxonomy does not ship,
    // so that its appearance can only come from the config edit below. `spike`
    // played this part until it became a real type.
    expect(before.stdout).not.toContain('`gizmo`');
    expect(before.stdout).not.toContain('`whittling`');

    // Bodies are app-rendered markdown documents, and the close-out is written
    // for the next session from the shipped shape — the gs-router field
    // finding this pins: agents wrote terminal-compressed one-line blobs.
    expect(before.stdout).toContain('Bodies are read in the app, not the terminal');
    expect(before.stdout).toContain('ork prompt close.md');
    expect(before.stdout).toMatch(/written for the \*\*next\*\* session/);

    // Change the taxonomy on the data branch; the skill must follow it. The
    // control type declares its own status vocabulary, because statuses are
    // now per type: a word nothing in the seed config uses can only have
    // reached the skill by being read off this edit.
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');
    await writeFile(
      configPath,
      original.replace('  - blocks', '  - blocks\n  - discovers') +
        `
  gizmo:
    worktree: true
    statuses:
      - { name: whittling, category: todo }
      - { name: carving,   category: active }
      - { name: carved,    category: done }
      - { name: splinters, category: dropped }
`,
    );
    const after = await ork(['write-skill', '--print'], { cwd: fresh });
    expect(after.stdout).toContain('`discovers`');
    expect(after.stdout).toContain('- `gizmo` — gets a git worktree');
    expect(after.stdout).toContain(
      '# types: feature|bug|spike|doc|research|diagram|group|decision|gizmo',
    );
    expect(after.stdout).toContain(
      '- `gizmo`: `whittling` | `carving` | `carved` | `splinters`',
    );
    await rm(fresh, { recursive: true, force: true });
  });

  it('writes SKILL.md into the target directories', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'ork-skilldir-'));
    const result = await orkJson(['write-skill', '--dir', dir]);
    expect(result.source).toBe('graph');
    // The CLI reference, the wayfinder workflow that uses it, the interview
    // loop that resolves the tickets a map is made of, the synthesis that turns
    // a finished map into one document, the decomposition of that document
    // into the queue agents build from, and the worker that takes one item off
    // that queue and builds it.
    // The CLI reference and workflow skills render from the taxonomy; the
    // vendored diagram skill rides along because the seed taxonomy declares a
    // `diagram` type for its output.
    expect(result.skills).toEqual([
      'ork',
      'ork-wayfinder',
      'ork-interview',
      'ork-spec',
      'ork-tickets',
      'ork-implement',
      'diagram-design',
    ]);
    // Each generated skill is exactly one SKILL.md; the vendored one carries
    // its reference files beside its SKILL.md.
    for (const name of [
      'ork',
      'ork-wayfinder',
      'ork-interview',
      'ork-spec',
      'ork-tickets',
      'ork-implement',
      'diagram-design',
    ]) {
      expect(result.written).toContain(join(dir, name, 'SKILL.md'));
    }
    expect(result.written).toContain(join(dir, 'diagram-design', 'LICENSE'));
    expect(result.written).toContain(join(dir, 'diagram-design', 'references', 'style-guide.md'));
    const written = await readFile(join(dir, 'ork', 'SKILL.md'), 'utf8');
    expect(written).toContain('name: ork');
    expect(written).toContain('Edge types: `relates`');
    expect(await readFile(join(dir, 'ork-wayfinder', 'SKILL.md'), 'utf8')).toContain(
      'name: ork-wayfinder',
    );
    expect(await readFile(join(dir, 'ork-interview', 'SKILL.md'), 'utf8')).toContain(
      'name: ork-interview',
    );
    expect(await readFile(join(dir, 'ork-spec', 'SKILL.md'), 'utf8')).toContain('name: ork-spec');
    expect(await readFile(join(dir, 'ork-tickets', 'SKILL.md'), 'utf8')).toContain(
      'name: ork-tickets',
    );
    expect(await readFile(join(dir, 'ork-implement', 'SKILL.md'), 'utf8')).toContain(
      'name: ork-implement',
    );
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * The vendored diagram skill exists to fill `diagram` node bodies, so a
   * taxonomy without that type gets no drawing instructions — same shape as
   * the workflow skills gating on what the taxonomy can express.
   */
  it('ships diagram-design only when the taxonomy declares a diagram type', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-skilldiagram-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);

    const withType = await ork(['write-skill', '--print', 'diagram-design'], { cwd: fresh });
    // Our preamble, then the upstream document — one frontmatter block, ours.
    expect(withType.stdout).toMatch(/^---\nname: diagram-design\n/);
    expect(withType.stdout).toContain('license: MIT');
    expect(withType.stdout).toContain('ork create diagram');
    expect(withType.stdout).toContain('sandboxed iframe with scripts blocked');
    expect(withType.stdout).toContain('# Diagram Design');
    // The upstream frontmatter was stripped — one name declaration, ours.
    expect(withType.stdout.match(/^name: /gm)!.length).toBe(1);

    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');
    await writeFile(configPath, original.replace(/ {2}diagram:[\s\S]*?\n\n/, '\n'));
    const without = await ork(['write-skill', '--print', 'diagram-design'], { cwd: fresh });
    expect(without.code).toBe(1);
    expect(without.stdout + without.stderr).toContain("no skill 'diagram-design'");
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * Skills are rendered from this repo's live taxonomy; a default that reached
   * the user's home config would leak that taxonomy into every other project,
   * last repo to run `write-skill` winning silently. Without `--dir`, every
   * write must land inside the repo.
   */
  it('defaults to the repo skill directory only — never the home config', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-skillhome-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    await ork(['init'], { cwd: fresh });
    const result = await ork(['write-skill', '--json'], { cwd: fresh });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const written = JSON.parse(result.stdout).written as string[];
    expect(written.length).toBeGreaterThan(0);
    // macOS tmpdir is a symlink; the CLI resolves the repo root to its realpath.
    const repoSkills = join(await realpath(fresh), '.claude', 'skills');
    for (const file of written) expect(file.startsWith(repoSkills)).toBe(true);
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * Every `ork …` line the skills teach, checked against the CLI that has to
   * run it. A generated skill is the only documentation an agent session gets,
   * so a phantom flag in one does not read as a typo — it reads as an
   * instruction, and the session follows it into an exit-1 it cannot diagnose.
   * This walks the fenced shell blocks and asks the real `--help` for each.
   */
  it('teaches only commands and flags the CLI actually has', async () => {
    const helpCache = new Map<string, string>();
    const help = async (path: string[]): Promise<string> => {
      const key = path.join(' ');
      const cached = helpCache.get(key);
      if (cached !== undefined) return cached;
      const result = await ork([...path, '--help']);
      const text = result.stdout + result.stderr;
      helpCache.set(key, text);
      return text;
    };

    const dir = await mkdtemp(join(tmpdir(), 'ork-skillsurface-'));
    const written = await orkJson(['write-skill', '--dir', dir]);

    let checked = 0;
    for (const name of written.skills as string[]) {
      const skill = await readFile(join(dir, name, 'SKILL.md'), 'utf8');
      for (const [, block] of skill.matchAll(/```sh\n([\s\S]*?)```/g)) {
        // Join `\`-continued lines, then drop trailing comments and heredocs.
        for (const raw of block.replace(/\\\n\s*/g, ' ').split('\n')) {
          const line = raw
            .replace(/<<'EOF'.*$/, '')
            .replace(/#.*$/, '')
            .trim();
          if (!line.startsWith('ork ')) continue;
          const tokens = line.split(/\s+/).slice(1);
          const top = tokens[0];
          expect(await help([]), `${name}: unknown command '${top}'`).toContain(`  ${top}`);
          // `edge add`, `session close`: a group's own help lists subcommands.
          const path = /Commands:/.test(await help([top])) ? [top, tokens[1]] : [top];
          const usage = await help(path);
          for (const token of tokens) {
            if (!token.startsWith('--')) continue;
            const flag = token.split('=')[0];
            expect(usage, `${name}: '${line}' — no ${flag} on 'ork ${path.join(' ')}'`).toContain(
              flag,
            );
            checked += 1;
          }
        }
      }
    }
    // A silent zero would pass this test while checking nothing.
    expect(checked).toBeGreaterThan(30);
    await rm(dir, { recursive: true, force: true });
  });

  it('spells the wayfinder workflow out in full, for an agent holding nothing else', async () => {
    const skill = (await ork(['write-skill', '--print', 'ork-wayfinder'])).stdout;
    expect(skill).toMatch(/^---\nname: ork-wayfinder\n/);

    // The ordering rule this whole workflow turns on: a decision freezes when
    // it settles, so an empty frozen body is a resolution nothing can repair.
    const writeAt = skill.indexOf('ork body <ticket> --stdin');
    const closeAt = skill.indexOf('ork status <ticket> ruled');
    expect(writeAt).toBeGreaterThan(-1);
    expect(closeAt).toBeGreaterThan(writeAt);
    expect(skill).toContain('bricked');

    // Claiming: one operation with one winner, and the status beside it is
    // convention. The metadata idiom is gone from every recipe (`01M21W853G`).
    expect(skill).toContain('ork claim <ticket> --owner <your name>');
    expect(skill).toContain('ork status <ticket> deciding');
    expect(skill).toMatch(/ORK_CLAIM_CONFLICT/);
    expect(skill).toContain('ork release <ticket> --token <token>');
    // The close-out is a markdown document from the shipped shape, not a blob.
    expect(skill).toContain('ork prompt close.md');
    expect(skill).toMatch(/Bodies render as markdown in the app/);
    // Out of scope is a verdict plus housekeeping, in that order, inside the
    // section that teaches it: the scope note first (the verdict freezes the
    // ticket against any further meta), then the status, then the flag.
    const ritual = skill.slice(skill.indexOf('## Out of scope'));
    const scopeAt = ritual.indexOf('scope=out');
    const mootAt = ritual.indexOf('ork status <ticket> moot');
    const archiveAt = ritual.indexOf('ork archive <ticket>');
    expect(scopeAt).toBeGreaterThan(-1);
    expect(mootAt).toBeGreaterThan(scopeAt);
    expect(archiveAt).toBeGreaterThan(mootAt);
    // Archiving is not the verdict any more, and the skill says so.
    expect(skill).toMatch(/Archiving alone would hide the/);
    expect(skill).toMatch(/`archived` is \*\*not\*\* one of these/);
    expect(skill).toContain('ork restore <ticket>');
    // A blocker stops blocking at either terminal status, or when archived.
    expect(skill).toMatch(
      /blocker stops blocking once it is settled either way — `ruled` or `moot`/,
    );
    // Flavors, the HITL flag, and the one-per-session constraint.
    for (const flavor of ['research', 'prototype', 'grilling', 'task']) {
      expect(skill, flavor).toContain(`\`ticket=${flavor}\``);
    }
    expect(skill).toContain('hitl=yes');
    expect(skill).toMatch(/never resolve more than one ticket per session/i);
    expect(skill).toMatch(/research tickets excepted/i);
    // Second pass, fog as prose, and no index in the map body.
    expect(skill).toContain('second pass');
    expect(skill).toContain('Not yet specified');
    expect(skill).toContain('no "Decisions so far" index');
    // Never a bare ULID.
    expect(skill).toMatch(/short id/);
    expect(skill).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  });

  /**
   * The names in the workflow are the live taxonomy's, not a second copy of it.
   * A repo that calls its container an `epic` and its ticket a `verdict` must
   * get a skill that says so — otherwise the drift lands on whoever follows the
   * instructions, which is the failure this generation exists to prevent.
   */
  it('takes the wayfinder type and edge names from live config', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-wfdrift-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');

    const before = (await ork(['write-skill', '--print', 'ork-wayfinder'], { cwd: fresh })).stdout;
    expect(before).toContain('ork create group "<destination in a phrase>"');
    expect(before).toContain('a `decision` node, child of the map');

    const original = await readFile(configPath, 'utf8');
    await writeFile(
      configPath,
      original.replace(/^  group:$/m, '  epic:').replace(/^  decision:$/m, '  verdict:'),
    );
    const after = (await ork(['write-skill', '--print', 'ork-wayfinder'], { cwd: fresh })).stdout;
    expect(after).toContain('ork create epic "<destination in a phrase>"');
    expect(after).toContain('a `verdict` node, child of the map');
    expect(after).not.toContain('`decision` node');
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * Grilling is also a standalone act — "grill me about X", with no map
   * anywhere — which is why the interview is its own skill rather than a
   * section of the wayfinder ritual. The ritual points at it from the one
   * flavor that means "this ticket is a conversation".
   */
  it('cross-references the interview skill from the grilling flavor', async () => {
    const wayfinder = (await ork(['write-skill', '--print', 'ork-wayfinder'])).stdout;
    const flavorAt = wayfinder.indexOf('`ticket=grilling`');
    expect(flavorAt).toBeGreaterThan(-1);
    // In the flavor bullet itself, not in some unrelated paragraph.
    expect(wayfinder.slice(flavorAt, flavorAt + 240)).toContain('ork-interview');
  });

  it('spells the interview loop out in full, for an agent holding nothing else', async () => {
    const skill = (await ork(['write-skill', '--print', 'ork-interview'])).stdout;
    expect(skill).toMatch(/^---\nname: ork-interview\n/);

    // Rounds: the whole frontier at once, numbered and titled, recommendation
    // first — an interview with no recommendation hands the work back.
    expect(skill).toContain('Ask the whole frontier in one round');
    expect(skill).toContain('Q1 — <short title>');
    expect(skill).toMatch(/recommended answer, first/i);
    expect(skill).toContain('Recommended:');
    expect(skill).toMatch(/belongs to a later round/);

    // Facts are the agent's job, and a running lookup blocks only its own
    // branch — the rest of the frontier is still askable.
    expect(skill).toContain('Facts are your job. Decisions are theirs.');
    expect(skill).toContain('sub-agent');
    expect(skill).toContain('unsettled prerequisite');

    // Overflow graduates into a ticket under the map, or is named in the
    // resolution when there is no map to hang it on.
    expect(skill).toContain('ork create decision');
    expect(skill).toContain('ork edge add <new> blocks');
    expect(skill).toContain('second pass');
    expect(skill).toMatch(/resolution summary as an open question/);

    // Completion is an ACK, not an empty queue.
    expect(skill).toContain('The frontier is empty');
    expect(skill).toContain('explicitly ACKed');
    expect(skill).toContain('Take no action on the decision before that ACK');
    expect(skill).toMatch(/silence is not agreement/i);

    // The summary is prose in the conversation; the structured question tool is
    // for round questions only. A picker holding a wall of decisions is the
    // gs-router regression this pins against.
    expect(skill).toMatch(/as\s+prose in the conversation/);
    expect(skill).toMatch(/never put a summary, a resolution, or an ACK inside it/);
    expect(skill).toMatch(/Do not wrap the summary in a structured\s+question tool/);

    // Records are app-rendered markdown documents from the shipped shape.
    expect(skill).toContain('ork prompt close.md');
    expect(skill).toMatch(/Bodies render as markdown in the app/);

    // The freeze ordering: a decision frozen once settled cannot be given its
    // answer afterwards, so the write must come first.
    const writeAt = skill.indexOf('ork body <ticket> --stdin');
    const closeAt = skill.indexOf('ork status <ticket> ruled');
    expect(writeAt).toBeGreaterThan(-1);
    expect(closeAt).toBeGreaterThan(writeAt);

    // HITL discipline: claim, release, never answer the human's side. The
    // claim is the meta key — the status is the courtesy half, and the skill
    // has to say which is which or a session releases the wrong one.
    expect(skill).toContain('ork claim <ticket> --owner <your name>');
    expect(skill).toContain('ork status <ticket> deciding');
    expect(skill).toMatch(/The claim either wins or it does not/);
    expect(skill).toContain('ork release <ticket> --token <token>');
    expect(skill).toContain('ork claim <ticket> --json');
    expect(skill).toContain('ork status <ticket> proposed');
    expect(skill).toMatch(/has broken it/);

    // Domain modeling, all four session behaviors.
    expect(skill).toContain('Challenge terminology that contradicts the glossary');
    expect(skill).toContain('Refine fuzzy terms');
    expect(skill).toContain('Stress-test boundaries with concrete scenarios');
    expect(skill).toContain('Cross-reference the code');

    // The glossary is found by title, never by a pasted id, and is updated the
    // moment a term resolves rather than in a batch that never comes.
    expect(skill).toContain('ork search "domain glossary" --type doc');
    expect(skill).toMatch(/never\s+hardcode an id/);
    expect(skill).toContain('Update it the moment a term resolves');
    expect(skill).toContain('ork body <glossary> --stdin');
    expect(skill).toMatch(/No glossary yet\?/);
    // A living document takes the doc type's living word, not its record one —
    // the glossary is never finished, and `filed` would say it was.
    expect(skill).toContain('ork create doc "domain glossary" --status living');
    expect(skill).toMatch(/It stays `living`/);
    // The parked summary is the opposite intent in the same type: a record.
    expect(skill).toContain(
      'ork create doc "<what was decided, in a phrase>" --status filed --body-stdin',
    );

    // The ADR bar, all three clauses — and what happens below it.
    expect(skill).toContain('Reversal costs something real');
    expect(skill).toContain('A future reader needs the context');
    expect(skill).toContain('Genuine alternatives existed');
    expect(skill).toMatch(/lives where the work is/);

    // Never a bare ULID, same as the wayfinder skill.
    expect(skill).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  });

  /**
   * The glossary type is derived the same way the map's is — by behavior, from
   * live config — so a repo that calls its documents something else gets a
   * skill naming its own type. `doc` wins when it exists; otherwise the
   * heaviest plain type does, a document being the opposite of a container.
   */
  it('takes the interview type names from live config', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-ivdrift-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');

    const before = (await ork(['write-skill', '--print', 'ork-interview'], { cwd: fresh })).stdout;
    expect(before).toContain('ork search "domain glossary" --type doc');
    expect(before).toContain('ork create decision "<the question, sharply phrased>"');

    const original = await readFile(configPath, 'utf8');
    await writeFile(
      configPath,
      original
        .replace(/^  doc:$/m, '  handbook:')
        .replace(/^  group:$/m, '  epic:')
        .replace(/^  decision:$/m, '  verdict:'),
    );
    const after = (await ork(['write-skill', '--print', 'ork-interview'], { cwd: fresh })).stdout;
    // The document type is picked by weight, not by falling back to the map.
    expect(after).toContain('ork search "domain glossary" --type handbook');
    expect(after).toContain('ork create handbook "domain glossary" --status living');
    expect(after).not.toContain('--type doc');
    expect(after).not.toContain('--type epic');
    expect(after).toContain('ork create verdict "<the question, sharply phrased>"');
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * The seam the gs-router field test exposed: a map full of frozen decisions
   * and nobody's job to turn it into one document. The wayfinder ritual now
   * ends by naming what comes next, from inside the section that declares the
   * map finished — not in some unrelated paragraph a session skims past.
   */
  it('points the finished map at the spec skill', async () => {
    const wayfinder = (await ork(['write-skill', '--print', 'ork-wayfinder'])).stdout;
    const finishedAt = wayfinder.indexOf('## When the map is finished');
    expect(finishedAt).toBeGreaterThan(-1);
    expect(wayfinder.slice(finishedAt)).toContain('ork-spec');
    // And the CLI skill mentions it too, for a session holding only that one.
    expect((await ork(['write-skill', '--print'])).stdout).toContain('ork-spec');
  });

  it('spells the spec workflow out in full, for an agent holding nothing else', async () => {
    const skill = (await ork(['write-skill', '--print', 'ork-spec'])).stdout;
    expect(skill).toMatch(/^---\nname: ork-spec\n/);

    // Pure synthesis: the decisions are already made and frozen on the map, so
    // the one question this skill asks the user is the ACK.
    expect(skill).toContain('Synthesis, not an interview');
    expect(skill).toMatch(/Do not re-open them/);
    expect(skill).toMatch(/gap in the map/);
    expect(skill).toContain('ork-wayfinder');
    // It refuses to paper a guess over a ticket nobody resolved. "Everything
    // still open" is a cross-type question, so it is asked by category — a
    // per-type status name would miss the map's research and doc children.
    expect(skill).toContain('ork frontier <map>');
    expect(skill).toContain('ork ls <map> --status ruled');
    expect(skill).toContain('ork ls <map> --category todo');
    expect(skill).toContain('ork ls <map> --category active');
    expect(skill).toMatch(/Do not synthesize around an open decision/);

    // The upstream template, all seven sections.
    for (const section of [
      'Problem Statement',
      'Solution',
      'User Stories',
      'Implementation Decisions',
      'Testing Decisions',
      'Out of Scope',
      'Further Notes',
    ]) {
      expect(skill, section).toContain(`## ${section}`);
    }
    expect(skill).toMatch(/As an <actor>, I want <feature>, so that/);
    expect(skill).toMatch(/No file paths, no code snippets/);

    // Seams are found during synthesis and recorded — there is no
    // seam-confirmation round, which is where upstream stops to ask.
    expect(skill).toContain('## Testing seams');
    expect(skill).toMatch(/Identify the seams \*\*as you synthesize\*\*/);
    expect(skill).toMatch(/Do not stop to confirm the seams with the user/);

    // Decisions are linked in prose by title and short id; a doc with an edge
    // per decision is unreadable and says nothing the sentence did not.
    expect(skill).toContain('## Refer by name');
    expect(skill).toMatch(/Do\s+not wire an edge from the spec to every decision/);

    // The mandatory review, and why it cannot be the author who runs it.
    expect(skill).toContain('## The adversarial review (mandatory)');
    expect(skill).toMatch(/fresh subagent that has none of your context/);
    expect(skill).toMatch(/An untestable claim is a blocker/);
    expect(skill).toMatch(/You cannot review your own draft/);
    expect(skill).toMatch(/Every blocker is resolved before the ACK/);

    // The ACK is the owner's, in prose, and nothing happens before it.
    expect(skill).toContain('## The ACK');
    expect(skill).toMatch(/as\s+prose in the conversation/);
    expect(skill).toContain('confirm, or tell me what to change');
    expect(skill).toMatch(/Do not wrap it in a structured question tool/);
    expect(skill).toMatch(/Take no action before that ACK/);
    expect(skill).toContain('ork-tickets');

    // A spec is a document, and it takes document words: the draft is the
    // doc type's active name, the ACKed spec its record name. Not `living` —
    // this skill's whole discipline is that an ACKed spec is never edited.
    const draftAt = skill.indexOf('ork create doc "<what it specifies> — spec"');
    const doneAt = skill.indexOf('ork status <spec> filed');
    expect(draftAt).toBeGreaterThan(-1);
    expect(doneAt).toBeGreaterThan(skill.indexOf('## The adversarial review'));
    expect(doneAt).toBeGreaterThan(draftAt);
    expect(skill).toContain('--status draft');
    expect(skill).toContain('| the ACKed spec | status `filed`');
    expect(skill).not.toContain('--status living');

    // Revisions are new documents. The store will not stop you editing a done
    // `doc` in place — saying so is the point, since the rule is discipline.
    expect(skill).toMatch(/Never edit it in place/);
    expect(skill).toMatch(/not frozen by the store/);
    expect(skill).toContain('--edge supersedes:<old spec>');
    expect(skill).toContain('ork archive <old spec>');
    expect(skill).toMatch(/What did the builders\s+read\?/);

    // Carried over from the skills either side of it.
    expect(skill).toContain('ork claim <ticket> --owner <your name>');
    expect(skill).toContain('ork prompt close.md');
    expect(skill).toContain('ork session close --node <spec> --stdin');
    expect(skill).toMatch(/Bodies render as markdown in the app/);
    expect(skill).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  });

  /**
   * Same derivation discipline as the two skills before it: the spec's own
   * type, the map's, and the ticket type it synthesizes are read off live
   * config. A repo that renames all three gets a skill naming its own.
   */
  it('takes the spec type names from live config', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-specdrift-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');

    const before = (await ork(['write-skill', '--print', 'ork-spec'], { cwd: fresh })).stdout;
    expect(before).toContain('a `doc` node, child of the map');
    expect(before).toContain("the map's resolved `decision` children");

    const original = await readFile(configPath, 'utf8');
    await writeFile(
      configPath,
      original
        .replace(/^  doc:$/m, '  handbook:')
        .replace(/^  group:$/m, '  epic:')
        .replace(/^  decision:$/m, '  verdict:'),
    );
    const after = (await ork(['write-skill', '--print', 'ork-spec'], { cwd: fresh })).stdout;
    expect(after).toContain('a `handbook` node, child of the map');
    expect(after).toContain("the map's resolved `verdict` children");
    expect(after).toContain('ork create handbook "<what it specifies> — spec"');
    expect(after).not.toContain('`doc` node');
    expect(after).not.toContain('--type doc');

    // Drop `supersedes` and the revision stops teaching an edge that is gone.
    await writeFile(configPath, original.replace(/^  - supersedes$/m, ''));
    const noSupersedes = (await ork(['write-skill', '--print', 'ork-spec'], { cwd: fresh })).stdout;
    expect(noSupersedes).not.toContain('supersedes');
    expect(noSupersedes).toMatch(/Never edit it in place/);
    expect(noSupersedes).toContain('ork archive <old spec>');
    await rm(fresh, { recursive: true, force: true });
  });

  it('spells the tickets workflow out in full, for an agent holding nothing else', async () => {
    const skill = (await ork(['write-skill', '--print', 'ork-tickets'])).stdout;
    expect(skill).toMatch(/^---\nname: ork-tickets\n/);

    // The precondition: a draft spec has been through neither gate, and
    // tickets cut from one are claimed before anybody notices.
    expect(skill).toContain('## The spec must be ACKed first');
    // The gate is stated in the spec type's own words, both sides of it.
    expect(skill).toContain('- **`filed`** — ACKed. Go.');
    expect(skill).toContain('- **`draft`**, or anything else — still a draft');
    expect(skill).toContain('ork-spec');
    expect(skill).toMatch(/agreed-looking mistakes/);

    // Build tickets are features, not decisions, and they say so in meta.
    expect(skill).toContain('a `feature` node, child of the build group');
    expect(skill).toContain('`ticket=build`');
    expect(skill).toContain('--meta ticket=build');
    expect(skill).toContain('--edge implements:<spec>');

    // Tracer bullets, all four rules, and the failure mode they rule out.
    expect(skill).toMatch(/narrow but complete\*\* path through every layer/);
    expect(skill).toMatch(/demoable or verifiable on its own/);
    expect(skill).toMatch(/one fresh context window/);
    expect(skill).toMatch(/Prefactoring first/);
    expect(skill).toMatch(/horizontal ticket is the failure mode/);

    // Expand, migrate, contract — with the batches each their own ticket.
    expect(skill).toContain('## Wide refactors: expand, migrate, contract');
    expect(skill).toMatch(/\*\*Expand\*\* — add the new form beside the old/);
    expect(skill).toMatch(/each batch its own ticket/);
    expect(skill).toMatch(/\*\*Contract\*\* — delete the old form once no caller remains/);
    expect(skill).toMatch(/blast radius/);

    // The quiz gate: a numbered prose round, three questions, nothing created
    // until the owner says so out loud.
    expect(skill).toContain('## Quiz the owner (mandatory)');
    expect(skill).toMatch(/Create nothing until the owner approves the breakdown/);
    expect(skill).toContain('**Blocked by**');
    expect(skill).toContain('**What it delivers**');
    expect(skill).toMatch(/granularity feel right/);
    expect(skill).toMatch(/Should any tickets be merged, or split further/);
    expect(skill).toMatch(/do not wrap it in a structured question tool/);
    expect(skill).toMatch(/Publish on explicit approval\s*\n?only/);
    expect(skill).toMatch(/silence is not approval/);

    // The build group is a sibling, and the map stays a closed artifact.
    expect(skill).toContain('ork create group "<effort> — build"');
    expect(skill).toMatch(/sibling of the map\*\* — never under the/);
    expect(skill).toMatch(/closed planning artifact/);
    expect(skill).toContain('ork edge add <spec> relates <build group>');

    // Acceptance criteria in the body; blocking lives in edges, not prose.
    expect(skill).toContain('## Acceptance criteria');
    expect(skill).toContain('- [ ]');
    expect(skill).toMatch(/No "Blocked by" section/);
    expect(skill).toContain('ork edge add <blocker> blocks <blocked>');
    expect(skill).toContain('second pass');

    // Ready for an agent is computed, never labelled or stored.
    expect(skill).toMatch(/no `ready-for-agent` label/);
    expect(skill).toContain('ork frontier <build group>');
    expect(skill).toMatch(/stored copy of a derived\s+state is wrong/);

    // Carried over verbatim from the skills either side of it. A build ticket
    // is a feature, so its own vocabulary is the plain one — and the claim is
    // still the meta key, whatever the status beside it says.
    expect(skill).toContain('ork claim <ticket> --owner <your name>');
    expect(skill).toContain('ork status <ticket> active');
    expect(skill).toContain('| a claim | `ork claim` and `ork release`');
    expect(skill).toMatch(/The claim wins or it conflicts/);
    expect(skill).toMatch(/status back to `todo`/);
    expect(skill).toContain('ork status <ticket> done');
    expect(skill).toMatch(/One slice per session/);
    expect(skill).toContain('ork prompt close.md');
    expect(skill).toContain('ork session close --node <ticket> --stdin');
    expect(skill).toMatch(/Bodies render as markdown in the app/);
    expect(skill).toContain('## Refer by name');
    expect(skill).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  });

  /** Both directions of the pipeline seam, so neither half is a dead end. */
  it('cross-references the spec and tickets skills to each other', async () => {
    const spec = (await ork(['write-skill', '--print', 'ork-spec'])).stdout;
    const tickets = (await ork(['write-skill', '--print', 'ork-tickets'])).stdout;
    expect(spec).toContain('## Then hand it off');
    expect(spec.slice(spec.indexOf('## Then hand it off'))).toContain('ork-tickets');
    expect(tickets.slice(0, tickets.indexOf('## What a build ticket is'))).toContain('ork-spec');
    // And the wayfinder ritual names both, from the section that ends it.
    const wayfinder = (await ork(['write-skill', '--print', 'ork-wayfinder'])).stdout;
    const finished = wayfinder.slice(wayfinder.indexOf('## When the map is finished'));
    expect(finished).toContain('ork-spec');
    expect(finished).toContain('ork-tickets');
  });

  /**
   * The build ticket type is whatever this repo gives a worktree and bindings
   * to — the thing an agent opens a branch against — never the literal name
   * `feature`. And a taxonomy with nothing buildable in it can still plan and
   * still spec; it just has nowhere to put a build ticket, so that one skill
   * drops out on its own while the rest keep generating.
   */
  it('derives the build ticket type by behavior, and gates on it alone', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-tkdrift-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');

    await writeFile(configPath, original.replace(/^  feature:$/m, '  slice:'));
    const renamed = (await ork(['write-skill', '--print', 'ork-tickets'], { cwd: fresh })).stdout;
    expect(renamed).toContain('a `slice` node, child of the build group');
    expect(renamed).toContain('ork create slice "<title>"');
    expect(renamed).not.toContain('`feature` node');

    // Take away the worktree and the bindings and nothing is buildable. Every
    // occurrence, not the first: the taxonomy ships three buildable types, and
    // a non-global regex here stripped `feature` alone and left `bug` standing,
    // so the gate under test never closed.
    await writeFile(
      configPath,
      original.replace(/^    bindings: \[[^\]]*\]$/gm, '').replace(/^    worktree: true$/gm, ''),
    );
    const gone = await ork(['write-skill', '--print', 'ork-tickets'], { cwd: fresh });
    expect(gone.code).toBe(1);
    expect(gone.stderr).toMatch(/no skill 'ork-tickets'/);

    const dir = await mkdtemp(join(tmpdir(), 'ork-tknonedir-'));
    const result = JSON.parse(
      (await ork(['write-skill', '--dir', dir, '--json'], { cwd: fresh })).stdout,
    );
    // Planning and specs survive; only the build half drops out. The vendored
    // diagram skill gates on the diagram type, which this surgery left alone.
    expect(result.skills).toEqual([
      'ork',
      'ork-wayfinder',
      'ork-interview',
      'ork-spec',
      'diagram-design',
    ]);
    // And nothing left standing points at the skill that was gated away.
    for (const name of result.skills as string[]) {
      const text = await readFile(join(dir, name, 'SKILL.md'), 'utf8');
      expect(text, name).not.toContain('ork-tickets');
    }
    await rm(dir, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  });

  it('spells the worker loop out in full, for a session holding just a ref', async () => {
    const skill = (await ork(['write-skill', '--print', 'ork-implement'])).stdout;
    expect(skill).toMatch(/^---\nname: ork-implement\n/);
    // The trigger a fresh session matches on, in the siblings' shape.
    expect(skill).toMatch(/^description: .*\bUse when\b/m);

    // The ref names a build ticket — this repo's buildable type — and the
    // planning ticket type is the confusion worth refusing by name.
    expect(skill).toContain('a `feature` node');
    expect(skill).toContain('ork show <ref> --body');
    expect(skill).toContain('- A **`decision`** — a planning question, not work');
    expect(skill).toContain('ork-interview');

    // Takeability, in the build type's own words, before anything is touched.
    expect(skill).toContain('## Is it yours to take?');
    expect(skill).toContain('ork show <ticket> --json');
    expect(skill).toContain('- **`todo`** — the todo-category status');
    expect(skill).toContain('`active` means a session is on it');
    expect(skill).toContain('blocked: false');
    expect(skill).toContain('no `claimed` key under `meta`');
    expect(skill).toContain('archived: false');
    expect(skill).toContain('ork frontier <parent> --blocked');
    expect(skill).toMatch(/Never take a claim that is not yours/);
    expect(skill).toMatch(/stop and report which, and what it means/);

    // Claim first, with the operation — and the re-claim idiom replaced by
    // the inspection that is now the only recovery from a lost answer.
    expect(skill).toContain('ork claim <ticket> --owner <your name>');
    expect(skill).toContain('ork status <ticket> active');
    expect(skill).toMatch(/Acquisition is one operation with one winner/);
    expect(skill).toContain('ork claim <ticket> --json');
    expect(skill).toMatch(/never claim\s*\n?again/);
    const claimAt = skill.indexOf('ork claim <ticket> --owner <your name>');
    const briefAt = skill.indexOf('## Brief yourself from the graph');
    expect(claimAt).toBeGreaterThan(-1);
    expect(briefAt).toBeGreaterThan(claimAt);

    // The self-brief, in the order the skill teaches: the ticket, the spec it
    // implements, what the blockers learned, then the language.
    const specAt = skill.indexOf("The ticket's `implements` edge names it");
    const blockersAt = skill.indexOf('## Brief yourself from the graph');
    expect(specAt).toBeGreaterThan(briefAt);
    expect(skill.indexOf('ork show <spec> --body')).toBeGreaterThan(specAt);
    expect(skill.indexOf('ork backlinks <ticket>')).toBeGreaterThan(specAt);
    // Session records are hidden by default, so a plain `ls` would show none.
    expect(skill).toContain('ork ls <blocker> --hidden');
    expect(skill.indexOf('ork search "domain glossary" --type doc')).toBeGreaterThan(blockersAt);
    expect(skill).toMatch(/the whole document, not the excerpt/);

    // One slice, and the doctrine it defers to rather than restating.
    expect(skill).toMatch(/One ticket per session/);
    expect(skill).toContain('ork-tickets');
    expect(skill).toMatch(/do not restate\s*\n?it, build to it/);
    expect(skill).toContain('ork release <ticket> --token <token>');
    expect(skill).toMatch(/ORK_CLAIM_TOKEN_MISMATCH/);
    expect(skill).toContain('ork status <ticket> todo');

    // Finishing: read the body before replacing it — and the read is what the
    // replacement is conditional on (`01M21W85DD`) — then the bindings this
    // type actually declares, then the done-category status, then the record.
    const readAt = skill.indexOf('ork body <ticket> --json');
    const writeAt = skill.indexOf('ork body <ticket> --stdin --expect-body-version');
    expect(readAt).toBeGreaterThan(-1);
    expect(writeAt).toBeGreaterThan(readAt);
    expect(skill).toContain('ORK_PRECONDITION_REQUIRED');
    expect(skill).toContain('ORK_BODY_CONFLICT');
    expect(skill).toContain('ork bind <ticket> --pr 142 --branch feat/x');
    expect(skill).toContain('ork status <ticket> done');
    expect(skill).toContain('ork prompt close.md');
    expect(skill).toContain('ork session close --node <ticket> --stdin');
    expect(skill).toContain('## What changed');
    expect(skill.indexOf('ork session close')).toBeGreaterThan(
      skill.indexOf('ork status <ticket> done'),
    );

    expect(skill).toContain('## The ork facts this workflow assumes');
    expect(skill).toMatch(/Bodies render as markdown in the app/);
    expect(skill).not.toMatch(/\b[0-9A-HJKMNP-TV-Z]{26}\b/);
  });

  /**
   * The whole vocabulary the worker skill speaks is the ticket type's and the
   * spec type's, read off live config: rename the buildable type, its status
   * names and the word a finished document takes, and every instruction has to
   * move with them. A literal left anywhere in here is an instruction that
   * exits 1 in a session with no other documentation to check it against.
   */
  it('takes the worker skill vocabulary from live config', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-impldrift-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');

    await writeFile(
      configPath,
      original
        .replace(/^  feature:$/m, '  slice:')
        // The first status block in the file is the buildable type's own, and
        // `bug` and `spike` declare identical ones — so this replaces exactly
        // the one under test and leaves theirs to prove the skill followed the
        // type it was told to, not the first four words it found.
        .replace(
          '      - { name: todo,    category: todo }\n' +
            '      - { name: active,  category: active }\n' +
            '      - { name: done,    category: done }\n' +
            '      - { name: dropped, category: dropped }\n',
          '      - { name: queued,   category: todo }\n' +
            '      - { name: cutting, category: active }\n' +
            '      - { name: landed,  category: done }\n' +
            '      - { name: binned,  category: dropped }\n',
        )
        .replace(
          '      - { name: filed,   category: done }',
          '      - { name: sealed,  category: done }',
        ),
    );

    const skill = (await ork(['write-skill', '--print', 'ork-implement'], { cwd: fresh })).stdout;
    expect(skill).toContain('a `slice` node');
    expect(skill).toContain('- **`queued`** — the todo-category status');
    expect(skill).toContain('ork status <ticket> cutting');
    expect(skill).toContain('ork status <ticket> queued');
    expect(skill).toContain('ork status <ticket> landed');
    // The spec is a finished record in the document type's last done name.
    expect(skill).toContain('a finished record (`sealed`)');

    expect(skill).not.toContain('`feature` node');
    expect(skill).not.toMatch(/ork status <ticket> (todo|active|done)\b/);
    expect(skill).not.toContain('(`filed`)');
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * The worker skill answers to the tickets gate from the other end of it:
   * nothing buildable means no queue to take from, so generating a skill that
   * told a session to claim a `${build}` node would be naming a type this
   * taxonomy does not have. It drops out, and nothing left standing points at
   * it — a cross-reference to a gated-away skill is a dead end a session cannot
   * tell from its own mistake.
   */
  it('generates no worker skill when nothing in the taxonomy is buildable', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-implnone-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');
    await writeFile(
      configPath,
      original.replace(/^    bindings: \[[^\]]*\]$/gm, '').replace(/^    worktree: true$/gm, ''),
    );

    const gone = await ork(['write-skill', '--print', 'ork-implement'], { cwd: fresh });
    expect(gone.code).toBe(1);
    expect(gone.stderr).toMatch(/no skill 'ork-implement'/);

    const dir = await mkdtemp(join(tmpdir(), 'ork-implnonedir-'));
    const result = JSON.parse(
      (await ork(['write-skill', '--dir', dir, '--json'], { cwd: fresh })).stdout,
    );
    expect(result.skills).toEqual([
      'ork',
      'ork-wayfinder',
      'ork-interview',
      'ork-spec',
      'diagram-design',
    ]);
    for (const name of result.skills as string[]) {
      const text = await readFile(join(dir, name, 'SKILL.md'), 'utf8');
      expect(text, name).not.toContain('ork-implement');
      // The skill the worker takes its tickets from is gated away with it, so
      // the pair goes or stays together.
      expect(text, name).not.toContain('ork-tickets');
    }
    await rm(dir, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * Both ends of the handoff a worker session arrives through: the CLI skill a
   * session may be holding alone names the worker skill where it names the rest
   * of the pipeline, and the tickets skill names it exactly where it describes
   * working one. The worker skill points back at the doctrine it deliberately
   * does not restate.
   */
  it('points the base and tickets skills at the worker skill', async () => {
    const base = (await ork(['write-skill', '--print'])).stdout;
    const planning = base.slice(base.indexOf('## Planning something too big for one session'));
    expect(planning).toContain('ork-tickets');
    expect(planning).toContain('ork-implement');

    const tickets = (await ork(['write-skill', '--print', 'ork-tickets'])).stdout;
    const working = tickets.slice(tickets.indexOf('## Working a ticket'));
    expect(working).toContain('ork-implement');

    const implement = (await ork(['write-skill', '--print', 'ork-implement'])).stdout;
    expect(implement).toContain('ork-tickets');
  });

  /**
   * Blocking is the frontier's spine. A taxonomy without it cannot express
   * wayfinding at all, and half a workflow is worse than none — so the skill is
   * not generated rather than generated wrong. The interview skill is gated on
   * exactly the same condition: it is how a ticket gets resolved, so no ticket
   * type and no `blocks` edge leaves it nothing to resolve or to graduate into.
   * The spec skill too: with no frozen resolutions there is nothing to
   * synthesize, and no map was ever ordered into one.
   */
  it('generates neither workflow skill when the taxonomy cannot express one', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-wfnone-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');
    await writeFile(configPath, original.replace(/^  - blocks$/m, ''));

    const missing = await ork(['write-skill', '--print', 'ork-wayfinder'], { cwd: fresh });
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/no skill 'ork-wayfinder'/);

    const noInterview = await ork(['write-skill', '--print', 'ork-interview'], { cwd: fresh });
    expect(noInterview.code).toBe(1);
    expect(noInterview.stderr).toMatch(/no skill 'ork-interview'/);

    const noSpec = await ork(['write-skill', '--print', 'ork-spec'], { cwd: fresh });
    expect(noSpec.code).toBe(1);
    expect(noSpec.stderr).toMatch(/no skill 'ork-spec'/);

    const noTickets = await ork(['write-skill', '--print', 'ork-tickets'], { cwd: fresh });
    expect(noTickets.code).toBe(1);
    expect(noTickets.stderr).toMatch(/no skill 'ork-tickets'/);

    const noImplement = await ork(['write-skill', '--print', 'ork-implement'], { cwd: fresh });
    expect(noImplement.code).toBe(1);
    expect(noImplement.stderr).toMatch(/no skill 'ork-implement'/);

    const dir = await mkdtemp(join(tmpdir(), 'ork-wfnonedir-'));
    const result = JSON.parse(
      (await ork(['write-skill', '--dir', dir, '--json'], { cwd: fresh })).stdout,
    );
    expect(result.skills).toEqual(['ork', 'diagram-design']);
    expect(result.written).toContain(join(dir, 'ork', 'SKILL.md'));
    // Every workflow skill is gone; what remains beside the CLI skill is only
    // the vendored diagram skill's own tree.
    for (const file of result.written as string[]) {
      expect(
        file.startsWith(join(dir, 'ork', '')) || file.startsWith(join(dir, 'diagram-design', '')),
        file,
      ).toBe(true);
    }
    // And the CLI skill stops pointing at workflows this repo cannot run.
    const cli = await readFile(join(dir, 'ork', 'SKILL.md'), 'utf8');
    expect(cli).not.toContain('ork-wayfinder');
    expect(cli).not.toContain('ork-interview');
    expect(cli).not.toContain('ork-spec');
    expect(cli).not.toContain('ork-tickets');
    expect(cli).not.toContain('ork-implement');
    await rm(dir, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  });

  /**
   * Every status word the skills put inside an `ork` command, checked against
   * the config that has to accept it. A generated skill is the only
   * documentation an agent session gets, so a status name the taxonomy dropped
   * does not read as a typo in one — it reads as an instruction, and the
   * session follows it into an exit-1 naming names it has never heard of. This
   * is the status half of the command-surface walk above.
   */
  it('names only statuses the live config declares, in every skill', async () => {
    const info = await orkJson(['info']);
    const declared = Object.values(info.config.types as Record<string, any>).flatMap(
      (rule) => (rule.statuses ?? []).map((status: { name: string }) => status.name) as string[],
    );
    expect(declared).toContain('ruled');

    const dir = await mkdtemp(join(tmpdir(), 'ork-skillvocab-'));
    const written = await orkJson(['write-skill', '--dir', dir]);
    let checked = 0;
    for (const name of written.skills as string[]) {
      const skill = await readFile(join(dir, name, 'SKILL.md'), 'utf8');
      for (const word of statusWordsIn(skill)) {
        expect(declared, `${name}: teaches the status '${word}'`).toContain(word);
        checked += 1;
      }
      // `archived` left the status axis for a flag of its own. No instruction
      // may set it as a status, and none may filter on it as one — the CLI
      // refuses both, and a skill teaching either is teaching an exit-1.
      expect(skill, name).not.toMatch(/--status archived/);
      expect(skill, name).not.toMatch(/status `archived`/);
    }
    // A silent zero would pass this test while checking nothing.
    expect(checked).toBeGreaterThan(12);
    await rm(dir, { recursive: true, force: true });
  });

  /**
   * The status half of the derivation discipline the type names already hold
   * to. A repo that calls its ruling `settled` and its current document
   * `current` gets skills that say so — every command example, every table
   * row, in all five. The prose *about* a status stays put, because it is keyed
   * by the category, which no repo can rename.
   */
  it('takes every status name in every skill from live config', async () => {
    const fresh = await mkdtemp(join(tmpdir(), 'ork-stdrift-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: fresh })).stdout);
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');

    // Every name moves; every category stays. `name:` is what is rewritten, so
    // `category: done` and friends are untouched and the two layers stay
    // legible in the diff.
    await writeFile(
      configPath,
      original
        .replace(/name: todo\b/g, 'name: queued')
        .replace(/name: active\b/g, 'name: underway')
        .replace(/name: done\b/g, 'name: shipped')
        .replace(/name: dropped\b/g, 'name: binned')
        .replace(/name: proposed\b/g, 'name: tabled')
        .replace(/name: deciding\b/g, 'name: chewing')
        .replace(/name: ruled\b/g, 'name: settled')
        .replace(/name: moot\b/g, 'name: dead')
        .replace(/name: draft\b/g, 'name: sketch')
        .replace(/name: living\b/g, 'name: current')
        .replace(/name: filed\b/g, 'name: shelved'),
    );

    const dir = await mkdtemp(join(tmpdir(), 'ork-stdriftdir-'));
    const written = JSON.parse(
      (await ork(['write-skill', '--dir', dir, '--json'], { cwd: fresh })).stdout,
    );
    const skill = async (name: string) => readFile(join(dir, name, 'SKILL.md'), 'utf8');

    // The CLI reference lists each type's own vocabulary, and its one status
    // example speaks the type it names.
    const cli = await skill('ork');
    expect(cli).toContain('- `decision`: `tabled` | `chewing` | `settled` | `dead`');
    expect(cli).toContain('ork status <ref> shipped');

    // The wayfinder ritual: claim, release, resolve, rule out.
    const wayfinder = await skill('ork-wayfinder');
    expect(wayfinder).toContain('ork status <ticket> chewing');
    expect(wayfinder).toContain('ork status <ticket> settled');
    expect(wayfinder).toContain('ork status <ticket> dead');
    expect(wayfinder).toContain('set the status back to `tabled`');
    expect(wayfinder).toContain('| out of scope | a `dead` ticket, archived');
    expect(wayfinder).toContain('ork ls <map> --status settled');
    // The prose is keyed by category, so it followed the rename in place.
    expect(wayfinder).toContain('- `settled` — **resolved**, and frozen');
    expect(wayfinder).toContain('- `dead` — **ruled out**');

    // The interview: the glossary is living, a parked summary is a record.
    const interview = await skill('ork-interview');
    expect(interview).toContain('ork create doc "domain glossary" --status current');
    expect(interview).toContain('--status shelved --body-stdin');
    expect(interview).toContain('ork status <ticket> tabled');

    // The spec: drafted in the doc's active word, ACKed into its record word.
    const spec = await skill('ork-spec');
    expect(spec).toContain('--status sketch');
    expect(spec).toContain('ork status <spec> shelved');
    expect(spec).toContain('| the ACKed spec | status `shelved`');

    // The build queue: a build ticket's own plain words.
    const tickets = await skill('ork-tickets');
    expect(tickets).toContain('- **`shelved`** — ACKed. Go.');
    expect(tickets).toContain('ork status <ticket> underway');
    expect(tickets).toContain('ork status <ticket> shipped');
    expect(tickets).toMatch(/status back to `queued`/);

    // And nothing anywhere still speaks the vocabulary this repo just left.
    const renamed = new Set(['queued', 'underway', 'shipped', 'binned', 'tabled', 'chewing',
      'settled', 'dead', 'sketch', 'current', 'shelved', 'closed', 'planned', 'retired']);
    for (const name of written.skills as string[]) {
      for (const word of statusWordsIn(await skill(name))) {
        expect([...renamed], `${name}: teaches the status '${word}'`).toContain(word);
      }
    }

    await rm(dir, { recursive: true, force: true });
    await rm(fresh, { recursive: true, force: true });
  });

  it('falls back to the seed taxonomy outside an ork repo, note on stderr', async () => {
    const bare = await mkdtemp(join(tmpdir(), 'ork-noskill-'));
    const result = await ork(['write-skill', '--print'], { cwd: bare });
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/built-in defaults/);
    expect(result.stdout.startsWith('---\nname: ork\n')).toBe(true);
    expect(result.stdout).toContain('- `feature`');
    await rm(bare, { recursive: true, force: true });
  });
});

/**
 * `ork zoom` — the only command that talks to the running app instead of the
 * graph. There is no daemon in this suite, so the two cases here are the
 * refusals; a real broadcast is the daemon suite's to prove.
 */
/**
 * Every request the CLI sends now carries an envelope: a correlation ID, the
 * logical session, and — for anything but a global op — the repository handle
 * (specification `01M21RJYQP`, decision 4). The stubs below answer the two
 * handshake ops so the exchange is the real one, and the assertions look at
 * the envelope as well as the op.
 */
interface StubRequest {
  op: string;
  args: unknown[];
  id?: string;
  session?: string;
  handle?: string;
}

const STUB_SESSION = 'stub-session';
const STUB_HANDLE = 'stub-handle';

/** The handshake half of a stub daemon; null for anything else to answer. */
function stubReply(request: StubRequest, id: string, title: string): unknown | null {
  if (request.op === 'session.open') {
    return { ok: true, result: { session: STUB_SESSION, epoch: 'stub-epoch', build: BUILD } };
  }
  if (request.op === 'repo.open') {
    return {
      ok: true,
      result: {
        handle: STUB_HANDLE,
        session: STUB_SESSION,
        epoch: 'stub-epoch',
        registration: {
          id: 'stub-registration',
          commonDir: '/stub/.git',
          incarnation: { device: '1', inode: '2', birth: '3' },
          checkout: '/stub',
          displayName: 'stub',
          availability: 'available',
        },
        info: { repoRoot: '/stub', dataDir: '/stub/.git/ork/worktree', branch: 'orchestrator', config: {} },
        availability: 'available',
      },
    };
  }
  if (request.op === 'session.close') return { ok: true, result: { closed: true, handles: 1 } };
  if (request.op === 'resolve') return { ok: true, result: { fm: { id, title } } };
  return null;
}

describe('ork zoom', () => {
  it('reports an unknown ref as ORK_NOT_FOUND, exactly as show does', async () => {
    // Resolution happens BEFORE the transport is inspected, so a typo reads as
    // a typo whether or not the window is open.
    const zoomed = await ork(['zoom', 'no-such-node-anywhere', '--json']);
    const shown = await ork(['show', 'no-such-node-anywhere', '--json']);
    expect(zoomed.code).toBe(1);
    expect(JSON.parse(zoomed.stdout).error.code).toBe('ORK_NOT_FOUND');
    expect(JSON.parse(shown.stdout).error.code).toBe('ORK_NOT_FOUND');
  });

  it('fails with ORK_NO_UI when no daemon owns the repo', async () => {
    const node = await orkJson(['create', 'feature', 'Point at me']);
    const result = await ork(['zoom', node.id, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_NO_UI');
  });

  it('posts one zoom op carrying the resolved id, and reports the count', async () => {
    // A daemon, as far as the CLI can tell: health, resolve, and the zoom op
    // itself. What is under test is the wiring — that the ref becomes an id,
    // that the id rides a `zoom` op, and that the daemon's answer is the
    // command's answer.
    const node = await orkJson(['create', 'feature', 'Stubbed zoom']);
    const posted: unknown[] = [];
    const socketPath = join(await mkdtemp(join(tmpdir(), 'ork-zoom-')), 'd.sock');
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        // A daemon a client may work with is one of the same build; anything
        // else is refused at connect before an op is composed.
        // `home` too: an explicit ORK_SOCKET is checked against the home this
        // CLI selected, and a stub that names no home is a stale override.
        res.end(JSON.stringify({ ok: true, build: BUILD, manifest: artifactBuild(), home: homeOf() }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const request = JSON.parse(Buffer.concat(chunks).toString()) as StubRequest;
        posted.push(request);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            stubReply(request, node.id, 'Stubbed zoom') ?? {
              ok: true,
              result: { navigation: 'nav-stub', outcome: 'navigated', reason: null },
            },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const result = await ork(['zoom', 'stubbed', '--json'], { env: { ORK_SOCKET: socketPath } });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        id: node.id,
        newTab: false,
        navigation: 'nav-stub',
        outcome: 'navigated',
        reason: null,
      });
      // The flag rides the op as a second argument, and a plain zoom says so
      // rather than omitting it: the daemon should not have to tell "the CLI
      // did not ask" apart from "the CLI asked for the tab on screen".
      const zoom = (posted as StubRequest[]).find((request) => request.op === 'zoom');
      expect(zoom?.args).toEqual([node.id, false]);
      // The envelope: a correlation ID and the session on every request, and
      // — since the follow ticket — the repository handle. "Explicit zoom
      // carries the CLI's repository handle and full resolved node ID"
      // (specification `01M21RJYQP`, decision 8): two clones hold matching node
      // IDs, and a window told to navigate to a bare one would have to guess.
      expect(zoom?.session).toBe(STUB_SESSION);
      expect(zoom?.id).toMatch(/^[0-9a-f]{16}$/);
      expect(zoom?.handle).toBe(STUB_HANDLE);
      // The graph read that resolved the ref did carry one.
      const resolved = (posted as StubRequest[]).find((request) => request.op === 'resolve');
      expect(resolved?.handle).toBe(STUB_HANDLE);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  /**
   * A stub service that answers `zoom` with whatever the window said, so the
   * three outcomes and their exit statuses can be driven without a webview.
   */
  async function withZoomStub(
    nodeId: string,
    title: string,
    reply: Record<string, unknown>,
    run: (socketPath: string) => Promise<void>,
  ): Promise<void> {
    const socketPath = join(await mkdtemp(join(tmpdir(), 'ork-zoom-')), 'd.sock');
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, build: BUILD, manifest: artifactBuild(), home: homeOf() }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const request = JSON.parse(Buffer.concat(chunks).toString()) as StubRequest;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(stubReply(request, nodeId, title) ?? reply));
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      await run(socketPath);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  it('exits 3 on ORK_UNKNOWN_DELIVERY — the move may well have happened', async () => {
    // The second unknown class. "A vanished UI or acknowledgement timeout
    // returns unknown delivery rather than claiming navigation" (decision 8),
    // and the exit-status rule is one rule about both unknown classes: 3, and
    // look at the window rather than sending it again.
    const node = await orkJson(['create', 'feature', 'Silent window']);
    await withZoomStub(
      node.id,
      'Silent window',
      {
        ok: false,
        error: { code: 'ORK_UNKNOWN_DELIVERY', message: 'the ork window did not answer' },
      },
      async (socketPath) => {
        const result = await ork(['zoom', node.id, '--json'], { env: { ORK_SOCKET: socketPath } });
        expect(result.code).toBe(3);
        expect(JSON.parse(result.stdout).error.code).toBe('ORK_UNKNOWN_DELIVERY');
      },
    );
  });

  it('exits 1 on a refusal, naming it, rather than reporting a move nobody made', async () => {
    const node = await orkJson(['create', 'feature', 'Refused zoom']);
    await withZoomStub(
      node.id,
      'Refused zoom',
      {
        ok: true,
        result: { navigation: 'nav-r', outcome: 'refused', reason: 'that repository is unavailable' },
      },
      async (socketPath) => {
        const result = await ork(['zoom', node.id, '--json'], { env: { ORK_SOCKET: socketPath } });
        expect(result.code).toBe(1);
        const doc = JSON.parse(result.stdout);
        expect(doc.error.code).toBe('ORK_NAV_REFUSED');
        expect(doc.error.message).toContain('that repository is unavailable');
      },
    );
  });

  it('exits 1 on a target the window could not find', async () => {
    const node = await orkJson(['create', 'feature', 'Vanished target']);
    await withZoomStub(
      node.id,
      'Vanished target',
      {
        ok: true,
        result: { navigation: 'nav-i', outcome: 'invalid', reason: 'the node is not there' },
      },
      async (socketPath) => {
        const result = await ork(['zoom', node.id, '--json'], { env: { ORK_SOCKET: socketPath } });
        expect(result.code).toBe(1);
        expect(JSON.parse(result.stdout).error.code).toBe('ORK_NAV_TARGET_INVALID');
      },
    );
  });

  it('sends --new-tab as the flag on the same op, and reports it back', async () => {
    // Decision `01m12qxf1r` §6. The CLI does not know what a tab or a
    // neighbourhood is — where the tab is rooted and how near "near" is are
    // the webview's rulings — so the whole of its job is carrying the ask.
    const node = await orkJson(['create', 'feature', 'Stubbed new-tab zoom']);
    const posted: unknown[] = [];
    const socketPath = join(await mkdtemp(join(tmpdir(), 'ork-zoom-')), 'd.sock');
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        // A daemon a client may work with is one of the same build; anything
        // else is refused at connect before an op is composed.
        // `home` too: an explicit ORK_SOCKET is checked against the home this
        // CLI selected, and a stub that names no home is a stale override.
        res.end(JSON.stringify({ ok: true, build: BUILD, manifest: artifactBuild(), home: homeOf() }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const request = JSON.parse(Buffer.concat(chunks).toString()) as StubRequest;
        posted.push(request);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            stubReply(request, node.id, 'Stubbed new-tab zoom') ?? {
              ok: true,
              result: { navigation: 'nav-stub-tab', outcome: 'navigated', reason: null },
            },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const result = await ork(['zoom', 'stubbed-new-tab', '--new-tab', '--json'], {
        env: { ORK_SOCKET: socketPath },
      });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        id: node.id,
        newTab: true,
        navigation: 'nav-stub-tab',
        outcome: 'navigated',
        reason: null,
      });
      const zoom = (posted as StubRequest[]).find((request) => request.op === 'zoom');
      expect(zoom?.args).toEqual([node.id, true]);
      expect(zoom?.handle).toBe(STUB_HANDLE);

      // And the human-readable line says where it went, because "zoomed X" on
      // a canvas that did not move is the confusion the flag exists to end.
      const plain = await ork(['zoom', 'stubbed-new-tab', '--new-tab'], {
        env: { ORK_SOCKET: socketPath },
      });
      expect(plain.code, plain.stdout + plain.stderr).toBe(0);
      expect(plain.stdout).toContain('in a new tab');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('resolves before it inspects the flag — an unknown ref is still ORK_NOT_FOUND', async () => {
    // The flag changes which canvas answers, never whether the ref is real.
    const zoomed = await ork(['zoom', 'no-such-node-anywhere', '--new-tab', '--json']);
    expect(zoomed.code).toBe(1);
    expect(JSON.parse(zoomed.stdout).error.code).toBe('ORK_NOT_FOUND');
  });

  it('surfaces the daemon\'s refusal — a running app is not a connected window', async () => {
    const socketPath = join(await mkdtemp(join(tmpdir(), 'ork-zoom-')), 'd.sock');
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        // A daemon a client may work with is one of the same build; anything
        // else is refused at connect before an op is composed.
        // `home` too: an explicit ORK_SOCKET is checked against the home this
        // CLI selected, and a stub that names no home is a stale override.
        res.end(JSON.stringify({ ok: true, build: BUILD, manifest: artifactBuild(), home: homeOf() }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const request = JSON.parse(Buffer.concat(chunks).toString()) as { op: string };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify(
            request.op === 'resolve'
              ? { ok: true, result: { fm: { id: '01STUB', title: 'Stub' } } }
              : { ok: false, error: { code: 'ORK_NO_UI', message: 'no ork window is connected' } },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const result = await ork(['zoom', 'anything', '--json'], { env: { ORK_SOCKET: socketPath } });
      expect(result.code).toBe(1);
      expect(JSON.parse(result.stdout).error.code).toBe('ORK_NO_UI');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('ork log', () => {
  it('reports commits as structured JSON, newest first', async () => {
    const node = await orkJson(['create', 'doc', 'Logged doc']);
    await orkJson(['status', node.id, 'draft']);
    const log = await orkJson(['log', node.id]);
    expect(log.id).toBe(node.id);
    expect(log.commits).toHaveLength(2);
    expect(log.commits[0].subject).toBe(`node: status ${node.id} → draft`);
    expect(log.commits[1].subject).toContain('node: create');
    for (const commit of log.commits) {
      expect(commit.sha).toMatch(/^[0-9a-f]{7,}$/);
      expect(commit.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }

    const human = await ork(['log', node.id]);
    expect(human.code).toBe(0);
    expect(human.stdout.trimEnd().split('\n')).toHaveLength(2);
  });
});

/**
 * The ticket's demo, run as a test: a repo initialized by this binary, driven
 * end to end in the new vocabulary and nothing else. It is deliberately not
 * scoped to the shared fixture repo — a greenfield graph starting honest is
 * the story, and a seed config that had drifted from the shipped taxonomy
 * would show up here and nowhere else.
 */
describe('a fresh repo, in the new vocabulary end to end', () => {
  let fresh: string;
  const cli = (args: string[]) => ork(args, { cwd: fresh });
  const cliJson = async (args: string[], opts: { input?: string } = {}) => {
    const result = await ork([...args, '--json'], { ...opts, cwd: fresh });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    return JSON.parse(result.stdout);
  };

  beforeAll(async () => {
    fresh = await mkdtemp(join(tmpdir(), 'ork-demo-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: fresh });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: fresh },
    );
    await cliJson(['init']);
  });

  afterAll(async () => {
    await rm(fresh, { recursive: true, force: true });
  });

  it('creates, claims, drops, archives, restores and queries — no dead words', async () => {
    const map = await cliJson(['create', 'group', 'Ship the thing']);
    const kid = (type: string, title: string) =>
      cliJson(['create', type, title, '--parent', map.id]);

    // Create: every actionable type is born at its own todo name.
    const feature = await kid('feature', 'The feature');
    const bug = await kid('bug', 'The regression');
    const spike = await kid('spike', 'The investigation');
    const decision = await kid('decision', 'The open question');
    const doc = await kid('doc', 'The reference');
    expect([feature, bug, spike].map((n) => n.status)).toEqual(['todo', 'todo', 'todo']);
    expect(decision.status).toBe('proposed');
    expect(doc.status).toBe('planned');
    expect([feature, bug, spike, decision, doc].every((n) => n.category === 'todo')).toBe(true);

    // The frontier offers the four actionable ones and not the doc.
    const offered = (await cliJson(['frontier', map.id])).nodes.map((n: any) => n.id);
    expect(offered).toEqual([feature.id, bug.id, spike.id, decision.id]);

    // Claim: the frontier gives it up without the status moving at all.
    await cliJson(['claim', feature.id, '--owner', 'warboss']);
    expect((await cliJson(['frontier', map.id])).nodes.map((n: any) => n.id)).not.toContain(
      feature.id,
    );
    expect((await cliJson(['show', feature.id])).status).toBe('todo');
    await cliJson(['status', feature.id, 'active']);
    await cliJson(['status', feature.id, 'done']);

    // Drop: the decision is ruled out, and stays settled.
    await cliJson(['status', decision.id, 'moot']);
    expect((await cliJson(['show', decision.id])).category).toBe('dropped');
    expect((await cli(['retitle', decision.id, 'reopened'])).code).toBe(1);

    // Archive: out of sight, and still saying what happened to it. The
    // out-of-scope ritual is these two acts, never the archive alone.
    const archived = await cliJson(['archive', decision.id]);
    expect(archived.archived).toBe(true);
    expect(archived.status).toBe('moot');
    expect((await cliJson(['ls', map.id])).nodes.map((n: any) => n.id)).not.toContain(decision.id);

    // Restore: reversible, status intact.
    expect((await cliJson(['restore', decision.id])).status).toBe('moot');
    expect((await cliJson(['ls', map.id])).nodes.map((n: any) => n.id)).toContain(decision.id);
    await cliJson(['archive', decision.id]);

    // Query: by name, by category across three vocabularies, and by the axis.
    await cliJson(['status', doc.id, 'living']);
    expect((await cliJson(['ls', map.id, '--status', 'living'])).nodes.map((n: any) => n.id)).toEqual([
      doc.id,
    ]);
    expect((await cliJson(['ls', map.id, '--category', 'todo'])).nodes.map((n: any) => n.id)).toEqual([
      bug.id,
      spike.id,
    ]);
    expect((await cliJson(['ls', map.id, '--category', 'done'])).nodes.map((n: any) => n.id)).toEqual([
      feature.id,
      doc.id,
    ]);
    expect((await cliJson(['ls', map.id, '--archived'])).nodes.map((n: any) => n.id)).toEqual([
      decision.id,
    ]);

    // Close out: the session record is born at the session type's one status.
    const summary =
      '## What changed\n- drove the whole vocabulary from the CLI\n## Decisions made\n- none\n## Open questions\n- none\n## Links\n- Commits: demo\n';
    const record = await cliJson(['session', 'close', '--node', feature.id, '--stdin'], {
      input: summary,
    });
    expect(record.status).toBe('closed');

    // Nothing in the graph carries a word from the dead vocabulary.
    const dump = JSON.parse((await cli(['export'])).stdout);
    expect(dump.problems).toEqual([]);
    expect(dump.nodes.map((n: any) => n.status)).not.toContain('idea');
    expect(dump.nodes.map((n: any) => n.status)).not.toContain('archived');
    expect(dump.nodes.every((n: any) => typeof n.archived === 'boolean')).toBe(true);
    expect(dump.nodes.every((n: any) => n.category !== null)).toBe(true);
    // Twenty-odd spawns of the real binary at ~200ms each sit right on vitest's
    // 5s default, so this one goes red on a loaded machine and nowhere else.
    // The budget is the only thing raised; every assertion above is unchanged.
  }, 20_000);
});

/**
 * Taxonomy evolution from the command line.
 *
 * Node types are seeded once at `ork init`, so a repo initialized before the
 * seed grew a type stays behind forever unless something brings it forward.
 * These are the two commands that do: the primitive, and the primitive run
 * over the whole seed diff.
 */
describe('ork config add-type / ork migrate --adopt-seed-types', () => {
  /** A repo whose data branch predates a seed type, committed and clean. */
  async function backdatedRepo(prefix: string, drop: string): Promise<{ dir: string; dataDir: string }> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    await execFileP('git', ['init', '-b', 'main'], { cwd: dir });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: dir },
    );
    const info = JSON.parse((await ork(['init', '--json'], { cwd: dir })).stdout);
    const configPath = join(info.dataDir, 'config.yml');
    const original = await readFile(configPath, 'utf8');
    const stripped = original.replace(new RegExp(` {2}${drop}:[\\s\\S]*?\\n\\n`), '');
    expect(stripped, `${drop} block not found`).not.toBe(original);
    await writeFile(configPath, stripped);
    await execFileP('git', ['add', '-A'], { cwd: info.dataDir });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'an older taxonomy'],
      { cwd: info.dataDir },
    );
    return { dir, dataDir: info.dataDir };
  }

  const commitCount = async (dataDir: string): Promise<number> =>
    Number((await execFileP('git', ['rev-list', '--count', 'HEAD'], { cwd: dataDir })).stdout.trim());

  it('adopts a seed type, and write-skill then installs what it gates', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-addtype-', 'diagram');
    expect((await ork(['info'], { cwd: dir })).stdout).not.toContain('diagram');

    const added = await ork(['config', 'add-type', 'diagram'], { cwd: dir });
    expect(added.code, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain('added type diagram');
    expect(added.stdout).toContain('the seed block, verbatim');
    // The hint names the command and the skill; it does not run it.
    expect(added.stdout).toContain('ork write-skill');
    expect(added.stdout).toContain('diagram-design');

    expect((await ork(['info'], { cwd: dir })).stdout).toContain('diagram   draft | current | retired');
    expect(
      (await execFileP('git', ['log', '-1', '--format=%s'], { cwd: dataDir })).stdout.trim(),
    ).toBe('config: add type diagram');

    // The Done-when this ticket is really about: the gated skill installs now.
    const skillDir = await mkdtemp(join(tmpdir(), 'ork-addtype-skills-'));
    const result = JSON.parse(
      (await ork(['write-skill', '--dir', skillDir, '--json'], { cwd: dir })).stdout,
    );
    expect(result.skills).toContain('diagram-design');
    expect(result.written).toContain(join(skillDir, 'diagram-design', 'SKILL.md'));

    await rm(skillDir, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('is a no-op, exit 0, on a type the branch already has', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-addtype-noop-', 'diagram');
    await ork(['config', 'add-type', 'diagram'], { cwd: dir });
    const before = await commitCount(dataDir);

    const again = await ork(['config', 'add-type', 'diagram'], { cwd: dir });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('already on this branch — nothing to do');
    // Idempotence is what the adopt loop is built on: no commit, no churn.
    expect(await commitCount(dataDir)).toBe(before);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('scaffolds a name the seed has never heard of, and prints the block', async () => {
    const { dir } = await backdatedRepo('ork-addtype-new-', 'diagram');
    const added = await ork(['config', 'add-type', 'runbook'], { cwd: dir });
    expect(added.code, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain('the seed taxonomy has no such type');
    expect(added.stdout).toContain('  runbook:');
    expect(added.stdout).toContain('{ name: todo, category: todo }');
    expect(added.stdout).toContain('actionable: true');
    // No vendored skill gates on it, so the hint names the command only.
    expect(added.stdout).toContain('ork write-skill');
    expect(added.stdout).not.toContain('diagram-design');

    // And the type is immediately usable, which is the point of the scaffold:
    // a node is born at `todo` and the frontier will hand it to somebody.
    const group = JSON.parse((await ork(['create', 'group', 'ops', '--json'], { cwd: dir })).stdout);
    const node = JSON.parse(
      (await ork(['create', 'runbook', 'restart the thing', '--parent', group.id, '--json'], {
        cwd: dir,
      })).stdout,
    );
    expect(node).toMatchObject({ type: 'runbook', status: 'todo' });
    expect(
      JSON.parse((await ork(['frontier', group.id, '--json'], { cwd: dir })).stdout).nodes.map(
        (n: any) => n.id,
      ),
    ).toContain(node.id);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('refuses a name that is not usable as a type', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-addtype-bad-', 'diagram');
    const before = await commitCount(dataDir);
    const bad = await ork(['config', 'add-type', 'Run Book'], { cwd: dir });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/usable type name/);
    expect(await commitCount(dataDir)).toBe(before);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('adds a type with declared statuses: info shows exactly those, in order, and a new node starts at the first', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-addtype-declared-', 'diagram');
    const declare = ['--status', 'active:active', '--status', 'superseded:done', '--status', 'retired:dropped'];
    const added = await ork(['config', 'add-type', 'memory', ...declare], { cwd: dir });
    expect(added.code, added.stdout + added.stderr).toBe(0);
    expect(added.stdout).toContain('added type memory — with its declared statuses, this block was written:');
    expect(added.stdout).toContain('{ name: superseded, category: done }');
    // Not takeable work: no todo-category status, so no `actionable: true`.
    expect(added.stdout).not.toContain('actionable');
    expect(
      (await execFileP('git', ['log', '-1', '--format=%s'], { cwd: dataDir })).stdout.trim(),
    ).toBe('config: add type memory');

    const info = await ork(['info'], { cwd: dir });
    expect(info.stdout).toMatch(/\n {2}memory +active \| superseded \| retired\n/);
    const infoJson = JSON.parse((await ork(['info', '--json'], { cwd: dir })).stdout);
    expect(infoJson.config.types.memory.statuses).toEqual([
      { name: 'active', category: 'active' },
      { name: 'superseded', category: 'done' },
      { name: 'retired', category: 'dropped' },
    ]);

    const group = JSON.parse((await ork(['create', 'group', 'user', '--json'], { cwd: dir })).stdout);
    const node = JSON.parse(
      (await ork(['create', 'memory', 'prefers short answers', '--parent', group.id, '--meta', 'scope=global', '--meta', 'provenance=explicit', '--json'], {
        cwd: dir,
      })).stdout,
    );
    expect(node).toMatchObject({ type: 'memory', status: 'active', meta: { scope: 'global', provenance: 'explicit' } });
    const moved = await ork(['status', node.id, 'superseded'], { cwd: dir });
    expect(moved.code, moved.stderr).toBe(0);
    expect(
      JSON.parse((await ork(['frontier', group.id, '--json'], { cwd: dir })).stdout).nodes.map((n: any) => n.id),
    ).not.toContain(node.id);
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it('refuses a declaration for an existing type, for a seed type, or that is malformed — and commits nothing', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-addtype-declared-bad-', 'diagram');
    await ork(['config', 'add-type', 'memory', '--status', 'active:active'], { cwd: dir });
    const before = await commitCount(dataDir);
    const refusals: Array<[string[], RegExp]> = [
      [['memory', '--status', 'open:todo'], /not an addition: type memory is already declared/],
      [['feature', '--status', 'open:todo'], /not an addition: type feature is already declared/],
      [['diagram', '--status', 'draft:todo'], /diagram is a seed type/],
      [['note', '--status', 'open'], /--status expects name:category/],
      [['note', '--status', 'open:live'], /'live' is not one of todo \| active \| done \| dropped/],
      [['note', '--status', 'Open:todo'], /not a usable status name/],
      [['note', '--status', 'open:todo', '--status', 'open:done'], /name open twice/],
    ];
    for (const [args, why] of refusals) {
      const bad = await ork(['config', 'add-type', ...args], { cwd: dir });
      expect(bad.code, args.join(' ')).toBe(1);
      expect(bad.stderr, args.join(' ')).toMatch(why);
    }
    expect(await commitCount(dataDir)).toBe(before);
    // Without a declaration, the existing type is still the plain no-op.
    const again = await ork(['config', 'add-type', 'memory'], { cwd: dir });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('memory is already on this branch — nothing to do');
    await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it('reports the addition in JSON', async () => {
    const { dir } = await backdatedRepo('ork-addtype-json-', 'diagram');
    const result = JSON.parse((await ork(['config', 'add-type', 'diagram', '--json'], { cwd: dir })).stdout);
    expect(result.added).toHaveLength(1);
    expect(result.added[0]).toMatchObject({ name: 'diagram', source: 'seed' });
    expect(result.commit).toMatch(/^[0-9a-f]{40}$/);

    const noop = JSON.parse((await ork(['config', 'add-type', 'diagram', '--json'], { cwd: dir })).stdout);
    expect(noop).toMatchObject({ added: [], present: ['diagram'], commit: null });
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('adopts every missing seed type in one commit, and says so twice the same way', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-adopt-', 'diagram');
    const before = await commitCount(dataDir);

    const dry = await ork(['migrate', '--adopt-seed-types', '--dry-run'], { cwd: dir });
    expect(dry.code, dry.stdout + dry.stderr).toBe(0);
    expect(dry.stdout).toContain('would add type diagram');
    expect(dry.stdout).toContain('dry run — nothing written');
    expect(await commitCount(dataDir)).toBe(before);

    const adopted = await ork(['migrate', '--adopt-seed-types'], { cwd: dir });
    expect(adopted.code, adopted.stdout + adopted.stderr).toBe(0);
    expect(adopted.stdout).toContain('added type diagram');
    expect(await commitCount(dataDir)).toBe(before + 1);
    expect((await ork(['info'], { cwd: dir })).stdout).toContain('diagram');

    const again = await ork(['migrate', '--adopt-seed-types'], { cwd: dir });
    expect(again.code).toBe(0);
    expect(again.stdout).toContain('every seed type is already on this branch — nothing to do');
    expect(await commitCount(dataDir)).toBe(before + 1);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  it('refuses --overrides on the adopt path, where it means nothing', async () => {
    const { dir } = await backdatedRepo('ork-adopt-bad-', 'diagram');
    const bad = await ork(['migrate', '--adopt-seed-types', '--overrides', 'nope.yml'], { cwd: dir });
    expect(bad.code).toBe(1);
    expect(bad.stderr).toMatch(/--overrides/);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);

  /**
   * Adoption is a taxonomy change on a branch that is already current, not a
   * format one: it must not restate a single node or touch the format stamp,
   * which is the whole distinction the two flags are keeping apart.
   */
  it('changes config.yml and nothing else', async () => {
    const { dir, dataDir } = await backdatedRepo('ork-adopt-scope-', 'diagram');
    const manifest = await readFile(join(dataDir, 'manifest.json'), 'utf8');

    const adopted = await ork(['migrate', '--adopt-seed-types'], { cwd: dir });
    expect(adopted.code, adopted.stdout + adopted.stderr).toBe(0);
    // None of the format migration's vocabulary appears on this path.
    expect(adopted.stdout).not.toContain('nodes restated');
    expect(adopted.stdout).not.toContain('format');

    const touched = (
      await execFileP('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: dataDir })
    ).stdout
      .trim()
      .split('\n');
    expect(touched).toEqual(['config.yml']);
    expect(await readFile(join(dataDir, 'manifest.json'), 'utf8')).toBe(manifest);
    await rm(dir, { recursive: true, force: true });
  }, 20_000);
});

describe('ork ls / search --since', () => {
  let recent: string;
  let old: any;
  let fresh: any;
  let group: any;

  const cli = (args: string[]) => ork(args, { cwd: recent });
  /**
   * Back-date the commit a command just made.
   *
   * The writer is the daemon now, not this process, so `GIT_AUTHOR_DATE` in
   * the CLI's environment reaches nothing — which is the point of the shared
   * service and not a gap in it. Amending the data branch's HEAD is the same
   * fact stated where the commit actually happened, and the recency map reads
   * author dates out of `git log` either way.
   */
  let dataDir: string;
  async function backdate(at: string): Promise<void> {
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--amend', '--no-edit', '--date', at],
      { cwd: dataDir, env: { ...process.env, GIT_AUTHOR_DATE: at } },
    );
  }
  const cliJson = async (args: string[], opts: { input?: string; at?: string } = {}) => {
    const result = await ork([...args, '--json'], { input: opts.input, cwd: recent });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    if (opts.at !== undefined) await backdate(opts.at);
    return JSON.parse(result.stdout);
  };

  beforeAll(async () => {
    recent = await mkdtemp(join(tmpdir(), 'ork-since-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: recent });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: recent },
    );
    dataDir = (await cliJson(['init'])).dataDir;
    group = await cliJson(['create', 'group', 'Quiet corner']);
    old = await cliJson(['create', 'feature', 'Settled long ago', '--parent', group.id], {
      at: '2020-01-02T00:00:00+00:00',
    });
    fresh = await cliJson(['create', 'feature', 'Still moving', '--parent', group.id]);
  });

  afterAll(async () => {
    await rm(recent, { recursive: true, force: true });
  });

  it('carries lastActivity on every node, in ls, show, search and export', async () => {
    const listed = await cliJson(['ls', group.id]);
    expect(listed.nodes.every((n: any) => 'lastActivity' in n)).toBe(true);
    expect((await cliJson(['show', old.id])).lastActivity).toMatch(/^2020-01-02T/);
    expect((await cliJson(['search', 'Still moving'])).results[0].lastActivity).not.toBeNull();
    const exported = await cliJson(['export']);
    expect(exported.nodes.every((n: any) => 'lastActivity' in n)).toBe(true);
  });

  it('keeps only what a rolling window covers', async () => {
    const ids = (listed: any) => listed.nodes.map((n: any) => n.id);
    expect(ids(await cliJson(['ls', group.id, '--since', '7d']))).toEqual([fresh.id]);
    expect(ids(await cliJson(['ls', group.id]))).toEqual([old.id, fresh.id]);
  });

  it('reads YYYY-MM-DD as a date', async () => {
    const ids = (listed: any) => listed.nodes.map((n: any) => n.id);
    expect(ids(await cliJson(['ls', group.id, '--since', '2019-01-01']))).toEqual([
      old.id,
      fresh.id,
    ]);
    expect(ids(await cliJson(['ls', group.id, '--since', '2099-01-01']))).toEqual([]);
  });

  it('filters search on the same field', async () => {
    const hits = async (since: string) =>
      (await cliJson(['search', 'o', '--since', since])).results.map((r: any) => r.id);
    expect(await hits('2019-01-01')).toContain(old.id);
    expect(await hits('7d')).not.toContain(old.id);
  });

  it('lets a session close-out bring its ticket back into the window', async () => {
    const quiet = await cliJson(['create', 'feature', 'Woken by a close-out', '--parent', group.id], {
      at: '2020-01-02T00:00:00+00:00',
    });
    const ids = async () =>
      (await cliJson(['ls', group.id, '--since', '7d'])).nodes.map((n: any) => n.id);
    expect(await ids()).not.toContain(quiet.id);
    await cliJson(['session', 'close', '--node', quiet.id, '--stdin'], {
      input:
        '## What changed\n\n- The ticket was worked and closed out.\n\n' +
        '## Decisions made\n\n- Nothing that binds the next session.\n\n' +
        '## Open questions\n\n- None outstanding.\n\n' +
        '## Links\n\n- Commits: none, this is a fixture.\n',
    });
    expect(await ids()).toContain(quiet.id);
  });

  it('refuses a form it does not understand, as a usage error', async () => {
    for (const bad of ['yesterday', '7', '0d', '-3d', '2026-13-01', '']) {
      const result = await cli(['ls', '--since', bad, '--json']);
      expect(result.code, `--since ${bad}`).toBe(1);
      expect(JSON.parse(result.stdout).error.code, `--since ${bad}`).toBe('ORK_USAGE');
    }
  });

  it('reports the same refusal on search', async () => {
    const result = await cli(['search', 'x', '--since', 'lately', '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout).error.code).toBe('ORK_USAGE');
  });
});

/**
 * `ork version` is the handshake made legible: which CLI, which daemon, and
 * whether they agree. It must answer with no daemon and without opening the
 * store, because that is exactly the situation it exists to diagnose.
 */
describe('ork version', () => {
  /**
   * A home with nothing serving it.
   *
   * This suite's own home has a live service — every other command needs one
   * — and `ork version`'s whole point is that it works when there is none, so
   * these two cases name an empty home of their own. It never starts one:
   * `ork version` resolves the socket path and reads it, and starting a
   * service to report that none is running would be the opposite of what the
   * command is for.
   */
  let quiet: string;
  beforeAll(async () => {
    quiet = await mkdtemp(join(tmpdir(), 'ork-version-quiet-'));
  });
  afterAll(async () => {
    await rm(quiet, { recursive: true, force: true });
  });

  it('names this CLI and reports no daemon for a repo with none', async () => {
    const result = await ork(['version', '--json'], { env: { ORK_HOME: quiet } });
    expect(result.code, result.stdout + result.stderr).toBe(0);
    const report = JSON.parse(result.stdout);
    // The checkout's own manifest, the same one this suite resolved: a
    // development CLI is a build like any other, never the literal `dev` the
    // handshake refuses.
    expect(report.cli.build).toBe(BUILD);
    expect(report.cli.manifest.revision).toBe(artifactBuild().revision);
    expect(report.cli.script).toContain('main.js');
    expect(report.daemon).toBeNull();
    expect(report.mismatch).toBe(false);
  });

  it('prints two columns and exits 0 without a daemon', async () => {
    const result = await ork(['version'], { env: { ORK_HOME: quiet } });
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(new RegExp(`^cli {5}${BUILD} {2}\\S+`, 'm'));
    expect(result.stdout).toContain('daemon  none running for this repo');
  });

  it('reports the installed home the shim resolves through', async () => {
    // The layout the app populates (decision `01M1WGV04P`), built by hand:
    // `ork version` must be able to name the build the `ork` on PATH would
    // run, which is not necessarily the one executing.
    const home = await mkdtemp(join(tmpdir(), 'ork-version-home-'));
    const build = '0b3d8f1e-2c4a-4d6b-9f10-7a5c3e8d2b41';
    const version = join(home, 'versions', build);
    await mkdir(version, { recursive: true });
    await writeFile(
      join(version, 'ork-build.json'),
      JSON.stringify({
        id: build,
        revision: 'aaa111',
        digest: 'd41d8cd9',
        builtAt: '2026-09-07T00:00:00Z',
        label: 'aaa111@2026-09-07T00:00:00Z',
      }),
    );
    await symlink(join('versions', build), join(home, 'current'));
    try {
      const result = await ork(['version', '--json'], { env: { ORK_HOME: home } });
      expect(result.code, result.stdout + result.stderr).toBe(0);
      const report = JSON.parse(result.stdout);
      expect(report.home.build).toBe(build);
      expect(report.home.manifest.label).toBe('aaa111@2026-09-07T00:00:00Z');
      expect(report.home.current).toContain('versions');
      // The prerequisites ork surfaces rather than ships.
      expect(report.bun.path).toBeTruthy();
      expect(report.bun.version).toMatch(/^\d+\.\d+\./);
      // Bun's own version, never the Node release Bun reports emulating.
      expect(report.bun.version).not.toBe(process.versions.node);
      expect(report.git.version).toMatch(/^\d+\./);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('says a home nothing has been installed into is empty', async () => {
    const home = join(tmpdir(), `ork-version-empty-${process.pid}`);
    const result = await ork(['version'], { env: { ORK_HOME: home } });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('nothing installed — launch the ork app');
    expect(result.stdout).toMatch(/^bun {5}\d+\.\d+\./m);
    expect(result.stdout).toMatch(/^git {5}\d+\./m);
  });
});

/**
 * The skills under .claude/skills are GENERATED — `ork write-skill` renders
 * them from the live taxonomy — and an edit made only to a checked-in copy is
 * silently reverted by the next regeneration. This guard makes that drift
 * loud: it renders every generated skill from this repo's own data branch and
 * demands the checked-in copies match byte for byte. When it fails, the fix
 * is always `bun run build && ORK_HOME=$(mktemp -d) bun packages/cli/dist/main.js
 * write-skill` after changing the generator — never editing SKILL.md by hand.
 * The scratch ORK_HOME matters: every CLI command is an election now, and one
 * run without it starts a service in your real Ork home.
 */
describe('checked-in skills track the generator', () => {
  it('.claude/skills matches a regeneration from the live taxonomy', async () => {
    const repoRoot = join(import.meta.dirname, '..', '..', '..');
    let configYml: string;
    try {
      ({ stdout: configYml } = await execFileP('git', ['show', 'orchestrator:config.yml'], {
        cwd: repoRoot,
      }));
    } catch {
      // No data branch here (a bare checkout of the sources, say) — then
      // there is no live taxonomy to regenerate from and nothing to guard.
      return;
    }
    const config = parseConfig(configYml);
    const skills: Record<string, string | null> = {
      ork: renderSkill(config),
      'ork-wayfinder': renderWayfinderSkill(config),
      'ork-interview': renderInterviewSkill(config),
      'ork-spec': renderSpecSkill(config),
      'ork-tickets': renderTicketsSkill(config),
      'ork-implement': renderImplementSkill(config),
    };
    for (const [name, expected] of Object.entries(skills)) {
      if (expected === null) continue; // taxonomy cannot express it — not generated
      const checked = await readFile(join(repoRoot, '.claude', 'skills', name, 'SKILL.md'), 'utf8');
      expect(
        checked,
        `${name}/SKILL.md drifted from the generator — regenerate with ork write-skill`,
      ).toBe(expected);
    }
  });
});

/**
 * Which checkout a command is about, and the fact that every one of them goes
 * through the shared home service (`01M21W82GR`).
 *
 * The whole suite above is already the second half of that: there is no
 * direct-store path left, so every `ork` in this file is a client of the
 * daemon started in `beforeAll`. What is left to prove here is the selector —
 * explicit `--repo`, then `ORK_REPO`, then the working directory — and that a
 * second checkout of one repository reaches one graph through one service.
 */
describe('which checkout a command is about', () => {
  let other: string;
  let mine: any;
  let theirs: any;

  beforeAll(async () => {
    other = await mkdtemp(join(tmpdir(), 'ork-other-'));
    await execFileP('git', ['init', '-b', 'main'], { cwd: other });
    await execFileP(
      'git',
      ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init'],
      { cwd: other },
    );
    await ork(['init'], { cwd: other });
    mine = JSON.parse((await ork(['create', 'feature', 'Here', '--json'])).stdout);
    theirs = JSON.parse(
      (await ork(['create', 'feature', 'Over there', '--json'], { cwd: other })).stdout,
    );
  }, 60_000);

  afterAll(async () => {
    await rm(other, { recursive: true, force: true });
  });

  const ids = (result: RunResult): string[] =>
    JSON.parse(result.stdout).nodes.map((node: any) => node.id);

  it('takes --repo, then ORK_REPO, then the working directory, in that order', async () => {
    // The working directory, which is this suite's own repo.
    expect(ids(await ork(['ls', '--json']))).toContain(mine.id);
    // ORK_REPO wins over it.
    expect(ids(await ork(['ls', '--json'], { env: { ORK_REPO: other } }))).toEqual([theirs.id]);
    // And an explicit --repo wins over ORK_REPO.
    expect(
      ids(await ork(['--repo', repo, 'ls', '--json'], { env: { ORK_REPO: other } })),
    ).toContain(mine.id);
    expect(
      ids(await ork(['--repo', other, 'ls', '--json'], { env: { ORK_REPO: repo } })),
    ).toEqual([theirs.id]);
  }, 60_000);

  it('reads one graph from a second checkout of the same repository', async () => {
    // A linked worktree is a second place to stand in one repository, and the
    // service opens it as one registration and one context — so a node created
    // from the main checkout is there from the worktree, through the same
    // daemon and with no second store anywhere.
    const worktree = await mkdtemp(join(tmpdir(), 'ork-wt-'));
    await rm(worktree, { recursive: true, force: true });
    await execFileP('git', ['worktree', 'add', '-q', worktree, '-b', `side-${Date.now()}`], {
      cwd: repo,
    });
    try {
      const listed = await ork(['ls', '--json'], { cwd: worktree });
      expect(listed.code, listed.stdout + listed.stderr).toBe(0);
      expect(ids(listed)).toContain(mine.id);
      // And a write from the worktree is visible from the main checkout.
      const made = JSON.parse(
        (await ork(['create', 'feature', 'From the worktree', '--json'], { cwd: worktree })).stdout,
      );
      expect(ids(await ork(['ls', '--json']))).toContain(made.id);
    } finally {
      await execFileP('git', ['worktree', 'remove', '--force', worktree], { cwd: repo }).catch(
        () => {},
      );
    }
  }, 60_000);

  it('keeps two repositories apart in one service', async () => {
    expect(ids(await ork(['ls', '--json'], { cwd: other }))).not.toContain(mine.id);
    expect(ids(await ork(['ls', '--json']))).not.toContain(theirs.id);
  }, 60_000);
});
