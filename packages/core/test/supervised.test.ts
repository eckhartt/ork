import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseProcStat, scanHolders, describeHolders, type ProcReader } from '../src/supervised/procfs.js';
import { checkLocalConfig, supportedGitVersion } from '../src/supervised.js';

/**
 * The `@ork/core/supervised` entry's boundaries, held by source.
 *
 * Behavioural tests cannot show the absence of a path: a single direct-Git
 * fallback in the managed module would pass every green suite, and a single
 * `bun:ffi` import reachable from a browser entry would only fail in a
 * browser. So the rules are walked on the emitted import graph and the
 * source, the same way `browser.test.ts` holds the browser entries.
 */

const SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const IMPORTS = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

function runtimeImports(file: string): string[] {
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return [...js.matchAll(IMPORTS)].map((match) => match[1]!);
}

function closureFrom(entry: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue = [resolve(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const specifiers = runtimeImports(file);
    seen.set(file, specifiers);
    for (const specifier of specifiers) {
      if (specifier.startsWith('.')) queue.push(resolve(dirname(file), specifier.replace(/\.js$/, '.ts')));
    }
  }
  return seen;
}

const modules = (closure: Map<string, string[]>): string[] => [...closure.keys()].map((f) => relative(SRC, f));
const specifiers = (closure: Map<string, string[]>): string[] => [...closure.values()].flat();

describe('the supervised entry stays off every other entry', () => {
  for (const entry of ['index.ts', 'remote.ts', 'browser.ts', 'preflight.ts']) {
    it(`${entry} reaches no supervised module and no bun:ffi`, () => {
      const closure = closureFrom(entry);
      expect(modules(closure).filter((m) => m.startsWith('supervised') || m.startsWith('managedState'))).toEqual([]);
      expect(specifiers(closure)).not.toContain('bun:ffi');
    });
  }

  it('the supervised primitives do not load managed state; managed state is its own entry over them', () => {
    expect(modules(closureFrom('supervised.ts')).filter((m) => m.startsWith('managedState'))).toEqual([]);
    expect(modules(closureFrom('managedState.ts'))).toContain(join('supervised', 'managed.ts'));
  });

  it('is a check with teeth: the supervised entry itself reaches bun:ffi', () => {
    const closure = closureFrom('supervised.ts');
    expect(specifiers(closure)).toContain('bun:ffi');
    expect(modules(closure)).toContain(join('supervised', 'managed.ts'));
  });
});

describe('the managed module has no way to run Git but the runner', () => {
  const managed = readFileSync(join(SRC, 'supervised', 'managed.ts'), 'utf8');
  const code = managed.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

  it('imports no direct spawner and calls no bare git', () => {
    expect(code).not.toMatch(/\bspawnGitDirectly\b|\bdirectGit\b/);
    expect(code).not.toMatch(/(?<![.\w])(?:git|gitOk|lastActivityByNode)\(/);
    expect(code).not.toMatch(/node:child_process/);
    expect(code).not.toMatch(/\bexecFile|(?<![.\w])spawn\(|Bun\.spawn/);
  });

  it('builds every store over its own supervised spawner', () => {
    const opens = code.match(/OrkStore\.(?:open|init|openUnchecked)\(/g) ?? [];
    expect(opens.length).toBeGreaterThan(0);
    expect(code).toMatch(/spawnGit: this\.spawn/);
  });

  it('never unlocks, unlinks or truncates on the lock path', () => {
    for (const name of readdirSync(join(SRC, 'supervised'))) {
      const text = readFileSync(join(SRC, 'supervised', name), 'utf8');
      expect(text, name).not.toMatch(/LOCK_UN\b/);
      expect(text, name).not.toMatch(/\b(?:unlinkSync|unlink|rmSync|truncateSync|ftruncateSync|truncate)\(/);
      expect(text, name).not.toMatch(/O_TRUNC/);
    }
  });
});

describe('managed state runs no Git of its own and repairs nothing by deletion', () => {
  const files = readdirSync(join(SRC, 'managedState')).map((name) => ({
    name,
    code: readFileSync(join(SRC, 'managedState', name), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, ''),
  }));

  it('starts no process: every Git child goes through the managed graph spawner', () => {
    for (const { name, code } of files) {
      expect(code, name).not.toMatch(/node:child_process|\bexecFile|Bun\.spawn|\bspawnGitDirectly\b|\bdirectGit\b/);
      expect(code, name).not.toMatch(/(?<![.\w])(?:git|gitOk)\((?!graph)/);
    }
  });

  it('imports no legacy checkout registry, incarnation handle or daemon module', () => {
    for (const { name } of files) {
      for (const specifier of runtimeImports(join(SRC, 'managedState', name))) {
        expect(specifier, name).not.toMatch(/daemon|registry|identity|repo\//);
      }
    }
  });

  it('never unlocks, truncates or recursively removes, and unlinks only its own temporary files', () => {
    for (const { name, code } of files) {
      expect(code, name).not.toMatch(/LOCK_UN\b|O_TRUNC|\b(?:rmSync|rmdirSync|truncateSync|ftruncateSync)\(/);
      const unlinks = code.match(/unlinkSync\(([^)]*)\)/g) ?? [];
      for (const call of unlinks) expect(call, name).toMatch(/unlinkSync\((?:temp|`\$\{path\}\$\{suffix\}`)\)/);
    }
  });

  it('changes no mode it finds: only the staged copy of a restore is chmodded', () => {
    for (const { name, code } of files) {
      for (const call of code.match(/chmodSync\(([^)]*)\)/g) ?? []) expect(call, name).toBe('chmodSync(staged, 0o600)');
    }
  });
});

describe('/proc parsing and holder naming, deterministically', () => {
  const stat = (pid: number, comm: string, state: string, ppid: number, ticks: number): string =>
    `${pid} (${comm}) ${state} ${ppid} ${Array.from({ length: 17 }, (_, i) => i + 5).join(' ')} ${ticks} 0 0\n`;

  it('reads fields after the last parenthesis and refuses malformed lines', () => {
    expect(parseProcStat(stat(41, 'evil) R 1 (x', 'S', 7, 1234))).toEqual({
      pid: 41,
      comm: 'evil) R 1 (x',
      state: 'S',
      ppid: 7,
      startTicks: '1234',
    });
    expect(parseProcStat('41 (git S 7')).toBeNull();
    expect(parseProcStat('41 (git) S 7 1 2')).toBeNull();
  });

  const reader = (table: Record<number, { fds?: Array<[number, bigint, bigint]>; denied?: boolean; stat?: string }>): ProcReader => ({
    pids: () => Object.keys(table).map(Number),
    descriptors: (pid) => {
      const entry = table[pid]!;
      if (entry.denied) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      return entry.fds ?? [];
    },
    stat: (pid) => table[pid]!.stat ?? stat(pid, 'x', 'S', 1, 1),
    bootId: () => 'b00t\n',
    pidNamespace: () => '4026531836',
  });

  it('names holders with process identity, skips zombies and this process, counts the uninspectable', () => {
    const target = { dev: 1n, ino: 99n };
    const scan = scanHolders(target, {
      exclude: [10],
      proc: reader({
        10: { fds: [[3, 1n, 99n]] },
        20: { fds: [[3, 1n, 99n], [4, 1n, 98n]], stat: stat(20, 'git gc', 'S', 1, 555) },
        30: { fds: [[7, 1n, 99n]], stat: stat(30, 'gone', 'Z', 1, 556) },
        40: { denied: true },
        50: { fds: [[3, 2n, 99n]] },
      }),
    });
    expect(scan.holders).toEqual([{ pid: 20, comm: 'git gc', identity: 'linux:b00t:4026531836:555', fds: [3] }]);
    expect(scan.uninspectable).toBe(1);
    expect(describeHolders(scan)).toMatch(/PID 20 \(git gc, identity linux:b00t:4026531836:555\).*1 uninspectable/);
  });

  it('reports an uninspectable holder rather than nobody', () => {
    const scan = scanHolders({ dev: 1n, ino: 99n }, { proc: reader({ 40: { denied: true } }) });
    expect(scan.holders).toEqual([]);
    expect(describeHolders(scan)).toBe('held by an uninspectable process');
    const blind = scanHolders({ dev: 1n, ino: 99n }, {
      proc: { ...reader({}), pids: () => { throw new Error('EACCES'); } },
    });
    expect(blind.available).toBe(false);
    expect(describeHolders(blind)).toMatch(/cannot inspect/);
  });
});

describe('repository and version checks', () => {
  it('accepts exactly what git init writes and refuses anything else', () => {
    const ok = 'core.repositoryformatversion\n0\0core.filemode\ntrue\0core.bare\nfalse\0core.logallrefupdates\ntrue\0';
    expect(checkLocalConfig(ok, '/nonexistent')).toBe('sha1');
    expect(checkLocalConfig(`${ok}extensions.objectformat\nsha256\0`, '/nonexistent')).toBe('sha256');
    for (const bad of ['include.path\n/x\0', 'filter.x.clean\ncat\0', 'core.hookspath\n/x\0', 'remote.origin.url\nhttps://x\0', 'extensions.worktreeconfig\ntrue\0', 'core.fsmonitor\n/x\0']) {
      expect(() => checkLocalConfig(`${ok}${bad}`, '/nonexistent'), bad).toThrow(expect.objectContaining({ code: 'ORK_GIT_CONFIG' }));
    }
  });

  it('requires Git 2.42 or newer', () => {
    expect(supportedGitVersion('git version 2.42.0')).toBe(true);
    expect(supportedGitVersion('git version 2.56.0\n')).toBe(true);
    expect(supportedGitVersion('git version 3.0.0')).toBe(true);
    expect(supportedGitVersion('git version 2.41.1')).toBe(false);
    expect(supportedGitVersion('git version 2.34.1')).toBe(false);
    expect(supportedGitVersion('hub version 2.99')).toBe(false);
    expect(supportedGitVersion('')).toBe(false);
  });
});
