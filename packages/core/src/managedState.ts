/**
 * Managed service state: explicit bootstrap, protected SQLite metadata with
 * independent expected-state witnesses, restart diagnostics and controlled
 * maintenance (specification `01M44SZ5ZZ` §9). Reached through the
 * Node/Bun-only `@ork/core/supervised` entry, never the root or browser ones.
 */
export * from './managedState/durable.js';
export * from './managedState/protectedDb.js';
export * from './managedState/service.js';
