import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import viteConfig from '../../vite.config';

import {
  CONTRACT_MARKS,
  CONTRACT_MODULES,
  contractReason,
  isContractModule,
  marksIn,
} from './hotBoundary';

/**
 * The reload boundary, asserted from the build graph rather than from memory.
 *
 * Hot module replacement keeps a running module graph and swaps pieces of it,
 * so a hot-swapped protocol or IPC module leaves a page speaking one contract
 * while its build ID names another. The specification rules that out directly
 * (`01M21RJYQP`, decision 4): "Development hot reload is confined to
 * presentation modules: the reload boundary excludes every protocol and
 * contract module, and a build-graph test asserts that exclusion, so a running
 * build ID always names one protocol implementation."
 *
 * This is that test. Its teeth are the last case: a module that *becomes* a
 * contract module — by invoking a chassis command, listening for a chassis
 * event, or naming the daemon wire protocol — and is not declared fails here
 * until somebody declares it.
 */

const APP = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SRC = join(APP, 'src');
const SELF = fileURLToPath(import.meta.url);

/** Every app source file, repo-relative, minus this file and its classifier. */
const sourceFiles = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((path) => /\.tsx?$/.test(path))
  .map((path) => join(SRC, path))
  .filter((path) => path !== SELF && path !== join(SRC, 'build/hotBoundary.ts'))
  // Test files are not shipped modules and never reach a page's module graph.
  .filter((path) => !/\.test\.tsx?$/.test(path));

const repoRelative = (path: string) => `app/${relative(APP, path)}`;

describe('the declared contract modules', () => {
  it('all exist — a stale path would silently make the rule vacuous', () => {
    for (const module of CONTRACT_MODULES) {
      expect(() => readFileSync(join(APP, '..', module), 'utf8'), module).not.toThrow();
    }
  });

  it('are all outside the boundary, by absolute path and by repo-relative one', () => {
    // Vite hands a plugin absolute paths; a test enumerates relative ones.
    for (const module of CONTRACT_MODULES) {
      expect(isContractModule(module), module).toBe(true);
      expect(isContractModule(join(APP, '..', module)), module).toBe(true);
    }
  });

  it('covers the shared protocol package, which vite watches through the symlink', () => {
    // A workspace dependency is a symlink, so `@ork/core`'s modules are inside
    // the dev server's graph and would otherwise be hot-swappable.
    expect(isContractModule('/repo/packages/core/src/protocol.ts')).toBe(true);
    expect(isContractModule('/repo/packages/core/dist/browser.js')).toBe(true);
    expect(contractReason('/repo/packages/core/src/types.ts')).toBe(
      'the shared protocol and node model',
    );
  });

  it('covers the module the build manifest is injected into', () => {
    expect(isContractModule('app/src/data/buildManifest.ts')).toBe(true);
  });

  it('leaves presentation modules on the fast path', () => {
    // The boundary is only worth having if the other side of it is real.
    expect(isContractModule('app/src/canvas/NodeCard.tsx')).toBe(false);
    expect(isContractModule('app/src/pages/Welcome.tsx')).toBe(false);
    expect(contractReason('app/src/canvas/NodeCard.tsx')).toBeNull();
  });
});

describe('the build graph', () => {
  it('has no undeclared contract module anywhere in app source', () => {
    const undeclared = sourceFiles
      .map((file) => ({ file, marks: marksIn(readFileSync(file, 'utf8')) }))
      .filter(({ file, marks }) => marks.length > 0 && !isContractModule(repoRelative(file)))
      .map(
        ({ file, marks }) =>
          `${repoRelative(file)} ${marks.join(' and ')} — add it to CONTRACT_MODULES in ` +
          `app/src/build/hotBoundary.ts, or it will be hot-swapped under a running page`,
      );
    expect(undeclared).toEqual([]);
  });

  it('found the modules it was looking for', () => {
    // A scan that quietly matched nothing would report a clean bill of health
    // forever. Both marks must actually occur in this tree.
    const marked = sourceFiles.filter((file) => marksIn(readFileSync(file, 'utf8')).length > 0);
    expect(marked.length).toBeGreaterThan(3);
    for (const { pattern, what } of CONTRACT_MARKS) {
      expect(
        marked.some((file) => pattern.test(readFileSync(file, 'utf8'))),
        what,
      ).toBe(true);
    }
  });

  it('recognises each mark on its own', () => {
    expect(marksIn("import { invoke } from '@tauri-apps/api/core';")).toEqual([
      'invokes a chassis command',
    ]);
    expect(marksIn("await import('@tauri-apps/api/event');")).toEqual([
      'listens for a chassis event',
    ]);
    expect(marksIn("import type { ServerEvent } from '@ork/core/types';")).toEqual([
      'names the daemon wire protocol',
    ]);
    expect(marksIn('const x = 1;')).toEqual([]);
  });
});

describe('the vite config', () => {
  it('installs the plugin that enforces the boundary', () => {
    // The rule and its enforcement have to be the same rule: a classifier
    // nothing consults would pass every test here and swap contracts anyway.
    const plugins = (viteConfig as { plugins?: unknown[] }).plugins ?? [];
    const names = plugins
      .flat(Infinity)
      .map((plugin) => (plugin as { name?: string } | null)?.name)
      .filter(Boolean);
    expect(names).toContain('ork:contract-modules-are-not-hot');
  });

  it('turns an update to a contract module into a full reload, not a swap', () => {
    const plugins = (viteConfig as { plugins?: unknown[] }).plugins ?? [];
    const plugin = plugins
      .flat(Infinity)
      .find((p) => (p as { name?: string } | null)?.name === 'ork:contract-modules-are-not-hot') as {
      handleHotUpdate: (ctx: {
        file: string;
        server: { ws: { send: (payload: unknown) => void } };
      }) => unknown;
    };
    const sent: unknown[] = [];
    const server = { ws: { send: (payload: unknown) => sent.push(payload) } };

    const contract = plugin.handleHotUpdate({
      file: join(APP, 'src/data/connection.tsx'),
      server,
    });
    expect(sent).toEqual([{ type: 'full-reload', path: '*' }]);
    // An empty module list is how a plugin says "nothing here is hot".
    expect(contract).toEqual([]);

    sent.length = 0;
    const presentation = plugin.handleHotUpdate({
      file: join(APP, 'src/canvas/NodeCard.tsx'),
      server,
    });
    expect(sent).toEqual([]);
    expect(presentation).toBeUndefined();
  });

  it('injects the build manifest, so the page can name its own build', () => {
    const define = (viteConfig as { define?: Record<string, string> }).define ?? {};
    const injected = JSON.parse(JSON.parse(define.__ORK_BUILD_MANIFEST__!) as string) as {
      id: string;
    };
    expect(injected.id).toBeTruthy();
    expect(injected.id).not.toBe('dev');
  });
});
