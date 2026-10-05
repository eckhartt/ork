import { readFileSync, readdirSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { parseGraphList } from '../src/remote.js';

/**
 * What core keeps for the API server (ticket `01M44WQP7P`): the
 * administrator socket's client and protocol (`@ork/core/service-admin`) and
 * the graph-list contract. The server itself — keys, gate, ingress, the
 * administrator interface — is `@ork/api`, which core never imports.
 */

const SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const IMPORTS = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;
const imports = (file: string): string[] =>
  [
    ...ts
      .transpileModule(readFileSync(file, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } })
      .outputText.matchAll(IMPORTS),
  ].map((m) => m[1]!);

function closure(entry: string): { modules: string[]; specifiers: string[] } {
  const seen = new Map<string, string[]>();
  const queue = [resolve(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const specs = imports(file);
    seen.set(file, specs);
    for (const s of specs) if (s.startsWith('.')) queue.push(resolve(dirname(file), s.replace(/\.js$/, '.ts')));
  }
  return { modules: [...seen.keys()].map((f) => relative(SRC, f)), specifiers: [...seen.values()].flat() };
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(resolve(dir, e.name)) : e.name.endsWith('.ts') ? [resolve(dir, e.name)] : [],
  );
}

describe('the administrator client entry', () => {
  it('carries no SQLite, FFI, managed-state or supervised module', () => {
    const c = closure('serviceAdmin.ts');
    expect(c.modules.filter((m) => m.startsWith('managedState') || m.startsWith('supervised'))).toEqual([]);
    expect(c.specifiers).not.toContain('bun:ffi');
    expect(c.specifiers).not.toContain('bun:sqlite');
  });

  for (const entry of ['index.ts', 'remote.ts', 'browser.ts', 'preflight.ts', 'supervised.ts', 'managedState.ts']) {
    it(`${entry} does not reach it`, () => {
      expect(closure(entry).modules).not.toContain('serviceAdmin.ts');
    });
  }

  it('core never imports the API server package', () => {
    for (const file of sources(SRC)) {
      expect(imports(file).filter((s) => s.startsWith('@ork/api')), relative(SRC, file)).toEqual([]);
    }
    const pkg = JSON.parse(readFileSync(resolve(SRC, '..', 'package.json'), 'utf8'));
    expect(JSON.stringify(pkg)).not.toContain('@ork/api');
  });
});

describe('the graph list in the remote contract', () => {
  const G = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  it('accepts an empty list and validated summaries, tolerating additive keys; refuses duplicates and malformed summaries', () => {
    expect(parseGraphList({ graphs: [] })).toEqual({ graphs: [] });
    expect(parseGraphList({ graphs: [{ graphId: G, displayName: 'ork', availability: 'available' }], next: 1 })).toEqual({
      graphs: [{ graphId: G, displayName: 'ork', availability: 'available' }],
    });
    for (const bad of [null, [], {}, { graphs: {} }, { graphs: [{ graphId: G, displayName: 'ork', availability: 'unavailable' }] }]) {
      expect(() => parseGraphList(bad), JSON.stringify(bad)).toThrow();
    }
    const one = { graphId: G, displayName: 'ork', availability: 'available' };
    expect(() => parseGraphList({ graphs: [one, one] })).toThrow(/twice/);
  });
});

