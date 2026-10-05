/**
 * The API service's access slice — the `@ork/core/service-api` entry
 * (specification `01M44SZ5ZZ` §3, §4 and §9).
 *
 * Named keys and their audit over the protected service metadata, the
 * private administrator interface with its kernel-checked peer identity, the
 * final authorization gate, request-time authorization and discovery, and
 * the HTTP ingress for capabilities and graph discovery.
 *
 * Node/Bun-only, like `@ork/core/managed-state` beneath it: it binds libc
 * through `bun:ffi` for the peer check and opens SQLite, so it is never
 * reachable from the root, browser, remote or supervised entries
 * (`test/supervised.test.ts`). The administrator client a CLI needs is its
 * own small entry, `@ork/core/service-admin`.
 */
export * from './serviceApi/credentials.js';
export * from './serviceApi/gate.js';
export * from './serviceApi/access.js';
export * from './serviceApi/peer.js';
export * from './serviceApi/adminIpc.js';
export * from './serviceApi/http.js';
export * from './serviceApi/service.js';
