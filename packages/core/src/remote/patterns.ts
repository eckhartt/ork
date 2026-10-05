/**
 * The identifier grammars the remote contract and the server's commit seam
 * share — declared once, here, so a value one side accepts the other can carry
 * (specification `01M44SZ5ZZ`, Implementation Decisions §4 and §6).
 *
 * `operationMarker.ts` takes its operation-ID, revision and trailer-token
 * patterns from this file rather than holding copies, and `ids.ts` takes its
 * node-ID pattern from it: a client that validates an operation ID against the
 * contract is validating it against exactly what the commit marker will
 * accept, not against a second spelling that happens to agree today.
 *
 * Imports nothing. It sits in the `@ork/core/remote` closure.
 */

/**
 * A node's full ID: a ULID, upper-case Crockford base32, first character at
 * most 7 so the 48-bit timestamp cannot overflow.
 */
export const NODE_ID_RE = /^[0-7][0-9ABCDEFGHJKMNPQRSTVWXYZ]{25}$/;

/**
 * Client-generated operation ID: opaque, case-sensitive ASCII, 16–128 of
 * letters, digits, hyphen and underscore. Clients use random UUIDs.
 */
export const OPERATION_ID_RE = /^[A-Za-z0-9_-]{16,128}$/;

/** A Git revision: SHA-1 or SHA-256 object name, lowercase hex. */
export const REVISION_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * One opaque printable token as an operation-marker trailer can carry it:
 * actor ID, authority generation, request digest. No whitespace and no
 * newline, so a value can never forge a second trailer line.
 */
export const MARKER_TOKEN_RE = /^[A-Za-z0-9._:+/=-]{1,256}$/;

/**
 * An authority generation as the contract carries it. Opaque to clients; the
 * server mints a fresh random 256-bit value on activation, restore or
 * transfer. Its grammar *is* the marker token's, which is the compatibility
 * rule with the commit seam: every generation the contract admits is one the
 * content commit can record.
 */
export const GENERATION_RE = MARKER_TOKEN_RE;

/**
 * Catalogue operation names: lower camel case. The commit marker accepts this
 * grammar for its `Ork-Operation` trailer, and every catalogue name matches it
 * (checked by `test/remoteContract.test.ts`).
 */
export const OPERATION_NAME_RE = /^[a-z][A-Za-z0-9]{0,63}$/;

/**
 * What a type (or edge type) may be called — the taxonomy's own rule, which
 * `taxonomy.ts` re-exports from here so the contract and the config loader
 * cannot drift.
 */
export const TYPE_NAME_RE = /^[a-z][a-z0-9-]*$/;
