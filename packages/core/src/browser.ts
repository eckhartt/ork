/**
 * The half of @ork/core that has no machine underneath it — published as the
 * `@ork/core/types` subpath.
 *
 * The root entry re-exports the store, and the store reaches for `node:fs` and
 * `node:child_process`. A browser bundle that pulls one runtime value out of it
 * — a status list, an op name — gets the whole data plane and fails to build.
 * That is not a hypothetical: it cost the canvas a build, and the workaround
 * was to hand-copy constants that already existed here.
 *
 * So this entry holds the vocabulary the two sides share — the node model, the
 * wire protocol, and the derivations that are pure functions of them — and
 * nothing that touches a filesystem, a subprocess, or a clock.
 *
 * The invariant, checked by `test/browser.test.ts` on every run: **no module
 * reachable from this file imports anything but its siblings.** Not `node:*`,
 * not a third-party package. That is stricter than "works in a browser" on
 * purpose — it is a property a test can state in one line and nobody can
 * weaken by accident.
 *
 * `body.ts` is here because the webview needs canonical body text and body
 * versions for the same reason the daemon does — the editor's precondition and
 * its comparisons (`01M21W85DD`) — and it costs nothing to bring: it imports
 * nothing at all, which is why its SHA-256 is written out longhand rather than
 * taken from `node:crypto`.
 *
 * Which is why `ids.ts`, `fm.ts`, `validate.ts` and `defaults.ts` are absent
 * despite being browser-safe: they pull in `ulid` and `yaml`, and no client
 * has needed them yet. Adding one later is a line here plus whatever the
 * bundle costs — a decision worth making deliberately rather than by import.
 *
 * (The file is `browser.ts` rather than `types.ts` because `types.ts` is the
 * node model itself, and shadowing it would make a missed internal import
 * resolve to this barrel instead of failing — a silent cycle through the
 * `OrkError` subclasses.)
 */

export * from './types.js';
export * from './body.js';
export * from './status.js';
export * from './graph.js';
export * from './snapshot.js';
export * from './protocol.js';
export * from './viewState.js';
export * from './clientPersistence/deviceState.js';
export * from './build.js';

/**
 * Type-only: `config.ts` parses YAML, and clients read the config rather than
 * parse it. The declarations are free; `parseConfig` and its `yaml` dependency
 * stay on the node side.
 *
 * `status.ts` depends on this entry the same way — type-only — which is what
 * lets the takeability predicate take a config without dragging the parser
 * behind it.
 */
export type { OrkConfig, SessionProfile, TypeRule } from './config.js';
