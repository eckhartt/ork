/**
 * The runtime probe: what every suite in this repository asserts about the
 * process it is running inside, before it asserts anything about Ork.
 *
 * Testing gate 12 (specification `01M21RJYQP`): "The test suites run on the
 * Bun runtime, not on Node workers, and a probe asserts which runtime executed
 * them. Runtime/source builds and repository-scope tests must use disposable
 * state, never the user's live graph."
 *
 * Both halves are here because both are unobservable from inside a passing
 * suite. A suite run by `bunx vitest` or `bun run vitest` launches *Node*
 * workers — the runtime ruling (`01M21P31YA`) says so in as many words — and
 * every test still goes green, proving nothing about the runtime the artifacts
 * ship on. A suite that forgot to name an Ork home also goes green, and the
 * home it quietly elected a service in was the developer's own
 * (`scripts/test-home.mjs` records that incident).
 *
 * This module imports nothing but `node:` builtins and `vitest`, so a suite
 * can reach it by relative path from any package, the way
 * `wrong-runtime.ts` beside it already is.
 *
 * Three of the four suites assert both halves. The app suite asserts the
 * disposable-state half and records why it cannot assert the other — `elkjs`
 * takes a `Worker` constructor Bun's test workers do not have; see
 * `app/src/runtime.test.ts`, which fails if that ever silently changes.
 */
import { realpathSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { expect } from 'vitest';

/** The minimum the runtime ruling fixed. Kept in step with `MIN_BUN`. */
const MINIMUM: [number, number, number] = [1, 4, 2];

function parts(version: string): [number, number, number] {
  const [major = '', minor = '', patch = ''] = version.split('.');
  const n = (raw: string): number => {
    const value = Number.parseInt(raw, 10);
    return Number.isNaN(value) ? -1 : value;
  };
  return [n(major), n(minor), n(patch)];
}

/**
 * The runtime executing this file is Bun, at or above the version the ruling
 * fixed — asserted through `process.versions.bun`, never
 * `process.versions.node`.
 *
 * That distinction is the whole assertion. Under Bun, `process.versions.node`
 * reports a Node version Bun has never run, so a Node-style numeric check
 * passes on the wrong runtime; `process.versions.bun` is absent on Node and
 * present only on Bun, which makes it the one field that can tell them apart.
 * The `Bun` global is checked with it so a shimmed `process.versions` cannot
 * fake the answer on its own.
 */
export function assertBunRuntime(): void {
  const bun = process.versions.bun;
  expect(
    bun,
    'this suite is executing on a Node worker. run it with `bun --bun vitest run`: ' +
      '`bunx vitest` and `bun run vitest` both launch Node and prove nothing ' +
      'about the runtime the artifacts ship on',
  ).toBeTypeOf('string');
  expect((globalThis as { Bun?: unknown }).Bun, 'the Bun global is not here').toBeDefined();

  const found = parts(bun as string);
  const ordered =
    found[0] > MINIMUM[0] ||
    (found[0] === MINIMUM[0] &&
      (found[1] > MINIMUM[1] || (found[1] === MINIMUM[1] && found[2] >= MINIMUM[2])));
  expect(ordered, `bun ${bun} is older than the ${MINIMUM.join('.')} the ruling fixed`).toBe(true);
}

/**
 * Is `path` inside `parent` (or is it `parent`)?
 *
 * Both sides are resolved through their real path first, because on macOS the
 * temporary directory is one: `os.tmpdir()` answers `/var/folders/...` and a
 * directory made inside it and realpath'd — which is what
 * `scripts/test-home.mjs` hands out — is `/private/var/folders/...`. Comparing
 * the two as written would say a disposable home is not disposable.
 */
function within(path: string, parent: string): boolean {
  const real = (raw: string): string => {
    try {
      return realpathSync(resolve(raw));
    } catch {
      // A home that does not exist yet still has a real parent to judge it by.
      return resolve(raw);
    }
  };
  const inner = real(path);
  const outer = real(parent);
  return inner === outer || inner.startsWith(outer.endsWith(sep) ? outer : outer + sep);
}

/**
 * Nothing in this suite is pointed at the user's live installation.
 *
 * The three addresses a test can reach real state through are an Ork home
 * (which is a service, a database and a registry), the atc events socket
 * (which is the user's live agent fleet), and an explicit repository. Each is
 * required to name something disposable — under the OS temporary directory —
 * rather than merely to differ from the default, because "not the default
 * home" would still pass for a home somewhere in the user's documents.
 */
export function assertDisposableState(): void {
  const home = process.env.ORK_HOME;
  expect(
    home,
    'no ORK_HOME: this suite would elect a service in the ork home of whoever ran it. ' +
      'the vitest config sets one from scripts/test-home.mjs',
  ).toBeTypeOf('string');
  expect(resolve(home as string), 'that is the real ork home').not.toBe(
    resolve(join(homedir(), '.ork')),
  );
  expect(within(home as string, tmpdir()), `${home} is not under ${tmpdir()}`).toBe(true);

  const atc = process.env.ORK_ATC_EVENTS_SOCKET;
  expect(atc, 'no ORK_ATC_EVENTS_SOCKET: this suite would connect to the live atc').toBeTypeOf(
    'string',
  );
  expect(within(atc as string, tmpdir()), `${atc} is not under ${tmpdir()}`).toBe(true);

  // ORK_REPO is optional — most suites pass `--repo` per command — but if one
  // is inherited it must not be a checkout the user is working in.
  const repo = process.env.ORK_REPO;
  if (repo !== undefined && repo !== '') {
    expect(within(repo, tmpdir()), `ORK_REPO=${repo} is not a disposable checkout`).toBe(true);
  }
}
