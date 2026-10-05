/**
 * RemoteContract — the `@ork/core/remote` entry (specification `01M44SZ5ZZ`,
 * Implementation Decisions §1, §4 and §5).
 *
 * The one versioned schema owner for the centralized graph service: the
 * operation catalogue and its exact arguments, the success/failure envelopes,
 * receipts, error codes, capabilities and negotiation, the canonical body and
 * structural version encodings with their published vectors, and the shared
 * query adapter that the server and the CLI both answer list/search/backlinks/
 * frontier from. HTTP, MCP, CLI and GUI import it rather than redeclare it.
 *
 * ## Why it lives in core, behind its own entry
 *
 * The specification places RemoteContract beside RemoteClient in the API
 * package's module plan, with one hard constraint: browser-safe, with no
 * filesystem or OrkStore dependency. Every consumer — the CLI, the desktop
 * webview and the future server package — already depends on `@ork/core`, and
 * the query semantics it must share are core's (the status predicates, the
 * snapshot model). So the contract is a core module with its own subpath,
 * which keeps a client from depending on the server package and adds no
 * workspace or lockfile change. A future API package re-exports it; it does
 * not redefine it.
 *
 * ## The isolation rule
 *
 * Exactly as for `@ork/core/types` (`browser.ts`): no module reachable from
 * this file imports anything but its siblings — no `node:*`, no third-party
 * package, no store, Git, service or daemon module. `test/browser.test.ts`
 * walks the emitted import graph and pins the closure, so the day it grows is
 * a day someone has to say so.
 */

export * from './remote/patterns.js';
export * from './remote/canonical.js';
export * from './remote/versions.js';
export * from './remote/schema.js';
export * from './remote/query.js';
export * from './remote/results.js';
export * from './remote/contract.js';
export * from './remote/capabilities.js';
export * from './remote/fixtures.js';
export * from './remote/profiles.js';
export * from './remote/remoteClient.js';
export * from './remote/stream.js';
