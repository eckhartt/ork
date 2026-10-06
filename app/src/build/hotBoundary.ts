/**
 * The hot-reload boundary: which modules development may swap under a running
 * page, and which may not be swapped at all.
 *
 * Hot module replacement keeps a *running* module graph and replaces pieces of
 * it. That is exactly right for presentation — a colour, a layout, a component
 * — and exactly wrong for anything that defines what this build *is*. A page
 * whose connection module was hot-swapped is a page speaking one protocol with
 * a build ID naming another, which is the thing the whole build-identity
 * contract exists to make impossible (specification `01M21RJYQP`, decision 4:
 * "a running build ID always names one protocol implementation").
 *
 * So a contract module is never hot: `confineHotReload` in `vite.config.ts`
 * turns an edit to one into a full reload, which re-runs the page against the
 * manifest as it now stands. This module is the classifier both that plugin
 * and `hotBoundary.test.ts` use, so the rule and its test cannot drift.
 *
 * Pure on purpose — no `node:` imports — so the plugin, the test and (if it
 * ever needs to) the page can all hold the same rule.
 */

/**
 * The app modules that define a contract rather than a presentation.
 *
 * Paths are repo-relative and forward-slashed. Three kinds are in here, and
 * `contractReason` explains each: the daemon wire surface, the chassis IPC
 * surface, and the build identity itself.
 */
export const CONTRACT_MODULES: readonly string[] = [
  // The daemon wire surface: discovery, the handshake, the event stream.
  'app/src/data/connection.tsx',
  // Build identity: what this page reports itself as.
  'app/src/data/build.tsx',
  // The chassis IPC surface — every module that invokes a Rust command or
  // listens for one of its events. A component that both draws and invokes is
  // on this list too: the rule is one rule, and a page that hot-swapped half
  // of an IPC caller is exactly the state it exists to prevent.
  'app/src/data/chassis.ts',
  'app/src/data/dockBadge.ts',
  'app/src/data/serviceMarker.ts',
  'app/src/launch/open.ts',
  'app/src/launch/offer.ts',
  'app/src/launch/Recents.tsx',
  'app/src/canvas/TerminalPane.tsx',
  'app/src/editor/drafts.ts',
  'app/src/state/QuitBanner.tsx',
  // The daemon's event stream, module by module: each of these reads a frame
  // off the wire and acts on it.
  'app/src/canvas/presence.ts',
  'app/src/nav/driver.tsx',
  // The direct connection to migrated graphs (`01M44WRMWZ`): its provider, and
  // the chassis commands and stream event every remote graph request rides.
  'app/src/data/direct.tsx',
  'app/src/remote/native.ts',
];

/**
 * Everything under the core package is a contract module by construction: it
 * is the protocol and the node model, shared verbatim with the daemon. A
 * workspace dependency is a symlink, so vite watches and would happily
 * hot-swap it.
 */
const CORE_PACKAGE = /(^|\/)packages\/core\//;

/** The manifest the page was built with, injected by the vite config. */
const BUILD_INJECTION = /(^|\/)app\/src\/data\/buildManifest\.ts$/;

/** Normalize any path — absolute, `/@fs/`-prefixed, Windows — for matching. */
export function normalizeModulePath(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\/@fs/, '');
}

/**
 * Is this module part of a contract, and therefore outside the hot-reload
 * boundary?
 *
 * Matching is by path suffix so it works on the absolute paths vite hands a
 * plugin and on the repo-relative ones a test enumerates.
 */
export function isContractModule(file: string): boolean {
  const path = normalizeModulePath(file);
  if (CORE_PACKAGE.test(path)) return true;
  if (BUILD_INJECTION.test(path)) return true;
  return CONTRACT_MODULES.some(
    (module) => path === module || path.endsWith(`/${module}`),
  );
}

/**
 * Why a module is a contract module, for a test failure that has to tell
 * somebody what to do about it.
 */
export function contractReason(file: string): string | null {
  const path = normalizeModulePath(file);
  if (CORE_PACKAGE.test(path)) return 'the shared protocol and node model';
  if (BUILD_INJECTION.test(path)) return 'the build manifest injected into this page';
  return CONTRACT_MODULES.some((module) => path === module || path.endsWith(`/${module}`))
    ? 'a declared contract module'
    : null;
}

/**
 * The two independent marks of a contract module in app source, used by the
 * test to find modules that became one without being declared.
 *
 * `invoke(` and the Tauri event API are the chassis IPC surface; the wire
 * types are the daemon protocol surface. A module that gains either and is not
 * in `CONTRACT_MODULES` fails `hotBoundary.test.ts` — which is the point: the
 * boundary is asserted from the build graph, not from memory.
 */
export const CONTRACT_MARKS: readonly { pattern: RegExp; what: string }[] = [
  { pattern: /@tauri-apps\/api\/core/, what: 'invokes a chassis command' },
  { pattern: /@tauri-apps\/api\/event/, what: 'listens for a chassis event' },
  {
    pattern: /\b(?:RpcResponse|ServerEvent|HealthInfo|BuildManifest|RpcRequest)\b/,
    what: 'names the daemon wire protocol',
  },
];

/** Which marks a source file carries. Empty means it is presentation. */
export function marksIn(source: string): string[] {
  return CONTRACT_MARKS.filter(({ pattern }) => pattern.test(source)).map(({ what }) => what);
}
