import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * `src/browser.ts` is the `@ork/core/types` entry, and its whole reason to
 * exist is that nothing behind it reaches for a machine. This checks that by
 * walking the import graph the *compiler* emits — type-only imports are gone
 * by then, which is exactly the graph a bundler sees and the only one that
 * decides whether the canvas builds.
 */

const SRC = resolve(fileURLToPath(new URL('../src', import.meta.url)));

const IMPORTS = /\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

/** Specifiers surviving type erasure. Same emitter the real build uses. */
function runtimeImports(file: string): string[] {
  const js = ts.transpileModule(readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return [...js.matchAll(IMPORTS)].map((match) => match[1]!);
}

/** Every module the entry drags in, mapped to what each of them imports. */
function closureFrom(entry: string): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const queue = [resolve(SRC, entry)];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    const specifiers = runtimeImports(file);
    seen.set(file, specifiers);
    for (const specifier of specifiers) {
      if (specifier.startsWith('.')) {
        queue.push(resolve(dirname(file), specifier.replace(/\.js$/, '.ts')));
      }
    }
  }
  return seen;
}

const foreignImports = (closure: Map<string, string[]>): string[] =>
  [...closure]
    .flatMap(([file, specifiers]) =>
      specifiers
        .filter((specifier) => !specifier.startsWith('.'))
        .map((specifier) => `${relative(SRC, file)} imports '${specifier}'`),
    )
    .sort();

const modulesIn = (closure: Map<string, string[]>): string[] =>
  [...closure.keys()].map((file) => relative(SRC, file)).sort();

describe('the @ork/core/types entry', () => {
  const closure = closureFrom('browser.ts');

  it('reaches nothing outside its own siblings', () => {
    // Deliberately stronger than "no node:*". A rule with no exceptions is one
    // nobody has to litigate: the day this list is non-empty, the entry has
    // grown a dependency and someone should have to say so out loud.
    expect(foreignImports(closure)).toEqual([]);
  });

  it('is exactly the model, the statuses, the graph, the snapshot and the protocol', () => {
    // Pinned rather than sampled: adding a module to the browser surface is a
    // deliberate act with a bundle cost, so it should cost a line here too.
    //
    // `status.ts` is here because the takeability predicate has to be — the
    // canvas calling the same function as the CLI is the entire point of it,
    // and that is only possible on this side of the line. It takes an
    // `OrkConfig` type-only, so the YAML parser stays out of the closure.
    expect(modulesIn(closure)).toEqual([
      // Canonical body text and body versions: the snapshot carries them and
      // the editor compares against them, so both sides compute them one way.
      // It imports nothing at all, which is why its SHA-256 is longhand.
      'body.ts',
      'browser.ts',
      // Build identity: the webview names its own build and reads the
      // daemon's, so the manifest shape and the mismatch vocabulary are shared
      // with the daemon rather than re-declared in the app.
      'build.ts',
      'graph.ts',
      'protocol.ts',
      'snapshot.ts',
      'status.ts',
      'types.ts',
      // The arrangement's persistence boundary: the page produces the
      // documents and the daemon validates them, and one validator on two
      // sides is what makes a shape the page writes and a shape the daemon
      // stores the same shape. Pure functions of their argument — no
      // filesystem, no SQLite, no React (`01M21W86W9`).
      'viewState.ts',
    ]);
  });

  it('is a check with teeth — the root entry fails it', () => {
    // Without this, a walker that quietly resolved nothing would report a
    // clean bill of health forever. The root entry is the known-bad case:
    // it is why the subpath exists.
    const root = closureFrom('index.ts');
    expect(modulesIn(root)).toContain('store.ts');
    expect(foreignImports(root).filter((line) => line.includes("'node:"))).not.toEqual([]);
  });
});
