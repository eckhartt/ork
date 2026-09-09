import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BUN_OVERRIDE,
  MIN_BUN,
  STALE_OVERRIDE,
  atLeast,
  bunGuidance,
  bunPreflight,
  staleOverrideNotice,
} from '../src/preflight.js';

const packages = join(dirname(fileURLToPath(import.meta.url)), '../..');
const root = join(packages, '..');
const read = (path: string): string => readFileSync(join(root, path), 'utf8');

describe('the version comparison', () => {
  it('accepts the minimum and everything above it', () => {
    for (const version of ['1.4.2', '1.4.3', '1.5.0', '2.0.0', '1.4.10', '1.4.2-canary.3']) {
      expect(bunPreflight(version), version).toBeNull();
    }
  });

  it('refuses everything below it', () => {
    for (const version of ['1.4.1', '1.3.9', '1.0.0', '0.9.9']) {
      expect(bunPreflight(version), version).not.toBeNull();
    }
  });

  it('compares numerically, not as text', () => {
    // The whole reason this is not a string compare: '1.10.0' < '1.4.2'
    // lexically, and 1.10 is the release after 1.9.
    expect(atLeast('1.10.0', '1.4.2')).toBe(true);
    expect(atLeast('1.4.2', '1.10.0')).toBe(false);
  });

  it('treats an unparseable version as too old rather than waving it through', () => {
    expect(bunPreflight('not-a-version')).not.toBeNull();
    expect(bunPreflight('')).not.toBeNull();
  });
});

describe('the runtime check', () => {
  it('refuses a runtime that never claimed to be Bun', () => {
    // undefined is what `process.versions.bun` is on Node — the case the whole
    // preflight exists for.
    expect(bunPreflight(undefined)).not.toBeNull();
    expect(bunPreflight(null)).not.toBeNull();
  });

  it('reads Bun’s own version, where a Node-style check would have passed', () => {
    // Under Bun, process.versions.node reports a Node release Bun has never
    // run. This is that situation exactly: a runtime whose Node version sails
    // past any `>= 20` gate, and whose Bun version does not exist.
    const wrongRuntime = { node: process.versions.node, bun: undefined };
    const nodeStyleCheck = Number(wrongRuntime.node.split('.')[0]) >= 20;
    expect(nodeStyleCheck, 'the Node-style check must pass, or this proves nothing').toBe(true);
    expect(bunPreflight(wrongRuntime.bun)).not.toBeNull();
  });

  it('passes on the runtime actually executing this suite', () => {
    expect(bunPreflight(process.versions.bun)).toBeNull();
  });
});

describe('the guidance', () => {
  it('names the version needed, where to get it, and the override', () => {
    for (const message of [bunGuidance(null), bunGuidance('1.4.1')]) {
      expect(message).toContain(MIN_BUN);
      expect(message).toContain('bun.sh');
      expect(message).toContain(BUN_OVERRIDE);
    }
  });

  it('says which of the two failures happened', () => {
    expect(bunGuidance(null)).toContain('not Bun');
    expect(bunGuidance('1.4.1')).toContain('1.4.1');
  });

  it('warns off the node version, because it is the misleading one', () => {
    expect(bunGuidance(null)).toContain('process.versions.node');
  });
});

describe('the stale override', () => {
  it('says nothing when ORK_NODE is unset or empty', () => {
    expect(staleOverrideNotice({})).toBeNull();
    expect(staleOverrideNotice({ [STALE_OVERRIDE]: '' })).toBeNull();
  });

  it('names ORK_BUN as its replacement, and says the old one is ignored', () => {
    const notice = staleOverrideNotice({ [STALE_OVERRIDE]: '/usr/local/bin/node' });
    expect(notice).toContain(STALE_OVERRIDE);
    expect(notice).toContain(BUN_OVERRIDE);
    expect(notice).toContain('ignored');
    expect(notice).toContain('/usr/local/bin/node');
  });
});

/**
 * The structural half of "the guidance is printed before any store import".
 * The behavioural half runs the built entries on a rejected runtime
 * (packages/daemon/test/preflight.test.ts, packages/cli/test/preflight.test.ts);
 * this is what keeps the property from being re-broken by an innocent-looking
 * import added to an entry, since ESM evaluates imports before the importing
 * module's body and a bundle makes that invisible.
 */
describe('the entry points import nothing but the preflight', () => {
  const staticImports = (source: string): string[] =>
    [...source.matchAll(/^import\s[^;]*?from\s+'([^']+)';/gm)].map((match) => match[1] as string);

  it('leaves the preflight itself a leaf, with no imports at all', () => {
    const source = readFileSync(join(packages, 'core/src/preflight.ts'), 'utf8');
    expect(staticImports(source)).toEqual([]);
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\s*\(/);
  });

  for (const entry of ['daemon/src/main.ts', 'daemon/src/init.ts', 'cli/src/main.ts']) {
    it(`${entry} imports only the preflight, and reaches its body dynamically`, () => {
      const source = readFileSync(join(packages, entry), 'utf8');
      expect(staticImports(source)).toEqual(['@ork/core/preflight']);
      expect(source, 'the real entry must be behind a dynamic import').toMatch(
        /await import\('\.\/[a-z]+\.js'\)/,
      );
      // The gate has to be above the dynamic import, not merely present.
      expect(source.indexOf('bunPreflight(')).toBeLessThan(source.indexOf('await import('));
    });
  }
});

/**
 * The minimum is written down in six places — this module, every package's
 * `engines`, the chassis's launch gate, the shim the chassis installs, and the
 * README — because each of them is read by something that cannot see the
 * others. Nothing keeps them in step except this.
 */
describe('the Bun minimum is stated in one voice', () => {
  it('is the version the runtime ruling fixed', () => {
    expect(MIN_BUN).toBe('1.4.2');
  });

  it.each([
    'package.json',
    'packages/core/package.json',
    'packages/cli/package.json',
    'packages/daemon/package.json',
    'app/package.json',
  ])('%s declares it as the engine', (manifest) => {
    const engines = (JSON.parse(read(manifest)) as { engines?: Record<string, string> }).engines;
    expect(engines?.bun).toBe(`>=${MIN_BUN}`);
    expect(engines?.node, 'Node is not a prerequisite of anything ork ships').toBeUndefined();
  });

  it.each([
    'packages/core/package.json',
    'packages/cli/package.json',
    'packages/daemon/package.json',
    'app/package.json',
  ])('%s types against Bun rather than Node', (manifest) => {
    const dev = (JSON.parse(read(manifest)) as { devDependencies?: Record<string, string> })
      .devDependencies;
    expect(dev?.['@types/node'], 'bun-types/@types/bun carries the node: typings too').toBeUndefined();
    expect(dev?.['@types/bun']).toBeTruthy();
  });

  it('is the version the chassis probes for and the shim execs', () => {
    expect(read('app/src-tauri/src/launch.rs')).toContain(`MIN_BUN: &str = "${MIN_BUN}"`);
    expect(read('app/src-tauri/src/home.rs')).toContain(`Bun ${MIN_BUN} or newer`);
  });

  it('is the version the README names as the prerequisite, with no Node beside it', () => {
    const readme = read('README.md');
    expect(readme).toContain(`\u2265 ${MIN_BUN}`);
    expect(readme).not.toMatch(/node \u2265 \d/i);
    expect(readme).not.toMatch(/Node \u2265 \d\d/);
  });

  it('is the target the bundler builds for, on a platform Bun answers to', () => {
    const bundler = read('scripts/bundle-resources.mjs');
    expect(bundler).toContain("target: 'esnext'");
    expect(bundler).not.toContain("target: 'node20'");
    expect(bundler).toContain("platform: 'node'");
  });
});
