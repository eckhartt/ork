/**
 * The `@ork/core/client-persistence` entry: ClientPersistence, the device's
 * own durable state — application state, per-graph views and the per-record
 * compare-and-swap primitive drafts build on — with no daemon underneath.
 *
 * Node/Bun-only and off the root entry: the advisory lock binds libc's `flock`
 * through `bun:ffi` (reusing `supervised/lock.ts`'s binding read-only). The
 * pure document shapes are also on the browser-safe `@ork/core/types` entry,
 * so a webview validates the same shapes the store does.
 */
export * from './clientPersistence/deviceState.js';
export {
  DEVICE_LOCK_TIMEOUT_MS,
  ensurePrivateDir,
  withDeviceLock,
  writePrivateDocument,
  type DurableFaults,
} from './clientPersistence/durable.js';
export * from './clientPersistence/store.js';
export * from './clientPersistence/drafts.js';
export * from './clientPersistence/draftStore.js';
export * from './clientPersistence/draftSaver.js';
