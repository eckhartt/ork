/**
 * Canonical encodings for the remote contract's semantic versions
 * (specification `01M44SZ5ZZ`, Implementation Decisions §5).
 *
 * Two version families, one hash:
 *
 * - **`body-v1:`** — lowercase SHA-256 of the canonical body (CRLF → LF,
 *   whitespace trimmed from the end of the whole body, no terminal newline).
 *   Owned by `body.ts` and re-exported here unchanged, so the contract and the
 *   store cannot disagree about what a body version is.
 * - **`object-v1:`** — lowercase SHA-256 of the UTF-8 canonical JSON of one
 *   *field slot*. An absent field encodes as `["absent"]` and a present one as
 *   `["value", value]`, so no user value can impersonate the wrapper: a field
 *   holding the literal array `["absent"]` encodes as
 *   `["value",["absent"]]`.
 *
 * Canonical JSON has no insignificant whitespace, sorts object keys by Unicode
 * **code point** (not by UTF-16 code unit, which is what `Array#sort` does by
 * default and which orders U+1F600 before U+FF01), preserves array order, and
 * uses standard JSON string escaping and finite-number encoding. Anything JSON
 * cannot carry faithfully refuses rather than being coerced: `undefined`,
 * functions, symbols, bigints, non-finite numbers, sparse arrays, cycles,
 * symbol-keyed properties and non-plain objects (`Date`, `Map`, class
 * instances).
 *
 * Pure and dependency-free: the hash is `body.ts`'s longhand SHA-256, so the
 * browser and the server compute the same digest with the same code. The
 * published vectors in `fixtures.ts` pin the results.
 */

import { sha256Hex } from '../body.js';
import { OrkError } from '../types.js';

export { BODY_VERSION_PREFIX, bodyVersion, canonicalBody, isBodyVersion, sameBody } from '../body.js';

/** Every structural version this build writes and understands carries this prefix. */
export const OBJECT_VERSION_PREFIX = 'object-v1:';

/** Is this a structural version string this build could have written? */
export function isObjectVersion(value: unknown): value is string {
  return typeof value === 'string' && /^object-v1:[0-9a-f]{64}$/.test(value);
}

/**
 * One field as a precondition sees it: absent, or present with a value.
 *
 * Present-with-`null` is a value. That is the distinction the encoding exists
 * to keep — "nobody ever set a parent" and "the parent was explicitly cleared
 * to null" are different states, and a precondition that conflated them would
 * let one stand in for the other.
 */
export type FieldSlot =
  | { readonly present: false }
  | { readonly present: true; readonly value: unknown };

/** The absent slot. */
export const ABSENT: FieldSlot = Object.freeze({ present: false });

/** A present slot holding `value` (which may be `null`). */
export function present(value: unknown): FieldSlot {
  return { present: true, value };
}

/**
 * The slot `key` occupies on `record`.
 *
 * An own property is present; anything else — including a missing record — is
 * absent. An own property holding `undefined` is read as absent too: JSON
 * cannot carry `undefined`, so no wire value ever has one, and in memory it is
 * how an optional field is spelled when it is not set. A nested `undefined`
 * inside a present value is still refused by `canonicalJson`.
 */
export function slotOf(record: object | null | undefined, key: string): FieldSlot {
  if (record === null || record === undefined || !Object.hasOwn(record, key)) return ABSENT;
  const value = (record as Record<string, unknown>)[key];
  return value === undefined ? ABSENT : present(value);
}

/** The JSON value a slot encodes to, before serialization. */
export function encodeSlot(slot: FieldSlot): unknown[] {
  return slot.present ? ['value', slot.value] : ['absent'];
}

/**
 * Compare two strings by Unicode code point.
 *
 * UTF-16 code-unit order agrees with code-point order everywhere except where
 * a surrogate (0xD800–0xDFFF) meets a unit at or above 0xE000: the surrogate
 * is *smaller* as a unit but stands for a code point above 0xFFFF. Shifting
 * those two ranges past each other gives code-point order without decoding.
 */
export function compareCodePoints(a: string, b: string): number {
  const length = Math.min(a.length, b.length);
  for (let i = 0; i < length; i += 1) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x === y) continue;
    return rank(x) - rank(y);
  }
  return a.length - b.length;
}

function rank(unit: number): number {
  if (unit >= 0xd800 && unit <= 0xdfff) return unit + 0x2000;
  if (unit >= 0xe000) return unit - 0x800;
  return unit;
}

function refuse(path: string, why: string): never {
  throw new OrkError(`cannot canonicalize ${path}: ${why}`, 'ORK_VALIDATION');
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The canonical JSON text of `value`, or an `ORK_VALIDATION` refusal naming
 * the first unsupported part.
 */
export function canonicalJson(value: unknown): string {
  const stack = new Set<object>();
  const write = (v: unknown, path: string): string => {
    if (v === null) return 'null';
    switch (typeof v) {
      case 'boolean':
        return v ? 'true' : 'false';
      case 'string':
        return JSON.stringify(v);
      case 'number':
        if (!Number.isFinite(v)) refuse(path, `${v} is not a finite number`);
        return JSON.stringify(v);
      case 'object':
        break;
      default:
        refuse(path, `${typeof v} is not a JSON value`);
    }
    const obj = v as object;
    if (stack.has(obj)) refuse(path, 'it contains a cycle');
    stack.add(obj);
    let out: string;
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        if (!(i in obj)) refuse(`${path}[${i}]`, 'sparse arrays have no JSON form');
        parts.push(write(obj[i], `${path}[${i}]`));
      }
      out = `[${parts.join(',')}]`;
    } else {
      if (!isPlainObject(obj)) {
        refuse(path, `${obj.constructor?.name ?? 'this object'} is not a plain JSON object`);
      }
      if (Object.getOwnPropertySymbols(obj).length > 0) refuse(path, 'symbol keys have no JSON form');
      const keys = Object.keys(obj).sort(compareCodePoints);
      const parts: string[] = [];
      for (const key of keys) {
        const child = (obj as Record<string, unknown>)[key];
        if (child === undefined) refuse(`${path}.${key}`, 'undefined is not a JSON value');
        parts.push(`${JSON.stringify(key)}:${write(child, `${path}.${key}`)}`);
      }
      out = `{${parts.join(',')}}`;
    }
    stack.delete(obj);
    return out;
  };
  return write(value, '$');
}

/** `object-v1:` plus the lowercase SHA-256 of the slot's canonical JSON. */
export function objectVersion(slot: FieldSlot): string {
  return OBJECT_VERSION_PREFIX + sha256Hex(canonicalJson(encodeSlot(slot)));
}

/** The version an absent field always has. */
export const ABSENT_OBJECT_VERSION = objectVersion(ABSENT);

/** Lowercase SHA-256 of the canonical JSON of any value — the digest primitive. */
export function canonicalDigest(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
