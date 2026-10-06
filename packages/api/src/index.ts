/**
 * `@ork/api` — the centralized Ork API server package (specification
 * `01M44SZ5ZZ` §1 module plan: GraphService, MetadataStore access,
 * administrator commands and the HTTP/MCP adapters live here).
 *
 * So far: named keys and their audit over the protected service metadata,
 * the private administrator interface with its kernel-checked peer identity,
 * the final authorization gate, request-time authorization and discovery,
 * the HTTP ingress for capabilities and graph discovery, the MCP adapter over
 * the pinned SDK's streamable-HTTP transport, one admission controller shared
 * by every adapter, Ork's own OAuth connector (protected OAuth state,
 * request-bound owner approval, grants, and the hosted ingress that mounts
 * MCP only behind its carrier), the stopped-service
 * maintenance commands (`ork-api`), and GitHub repository registration — the
 * GitHub App connector and the registry's stable-identity lifecycle with
 * durable suspension and explicit reconnect — and the ticketed
 * snapshot-plus-event stream for direct GUI subscriptions.
 *
 * What stays in `@ork/core`, and why: the shared primitives this server is
 * built over and the contracts its clients speak — `@ork/core/remote` (the
 * single RemoteContract owner), `@ork/core/managed-state` (bootstrap,
 * protected metadata, its migration ledger and maintenance) and
 * `@ork/core/service-admin` (the administrator socket protocol and client the
 * `ork` CLI carries). Core never imports this package (core's
 * `test/serviceAdmin.test.ts`, this package's `test/boundaries.test.ts`);
 * clients never need it.
 *
 * Node/Bun-only: it binds libc through `bun:ffi` for the peer check and opens
 * SQLite.
 */
export * from './credentials.js';
export * from './gate.js';
export * from './access.js';
export * from './peer.js';
export * from './adminIpc.js';
export * from './http.js';
export * from './refusal.js';
export * from './mcp.js';
export * from './admission.js';
export * from './oauth.js';
export * from './connector.js';
export * from './github.js';
export * from './registry.js';
export * from './historyImport.js';
export * from './journal.js';
export * from './authority.js';
export * from './graphService.js';
export * from './publication.js';
export * from './checkpoint.js';
export * from './health.js';
export * from './serve.js';
export * from './service.js';
export * from './restore.js';
export * from './streamTickets.js';
export * from './streams.js';
