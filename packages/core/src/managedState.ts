/**
 * Managed service state: explicit bootstrap, protected SQLite metadata with
 * independent expected-state witnesses, restart diagnostics and controlled
 * maintenance (specification `01M44SZ5ZZ` §9).
 *
 * Its own Node/Bun-only entry, `@ork/core/managed-state`: a consumer of the
 * supervised primitives (`@ork/core/supervised`), not part of them, and
 * never reachable from the root or browser entries
 * (`test/supervised.test.ts`).
 */
export * from './managedState/durable.js';
export * from './managedState/protectedDb.js';
export * from './managedState/service.js';
