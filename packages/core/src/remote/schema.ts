/**
 * A deliberately small validator for the remote contract's argument shapes.
 *
 * The `@ork/core/remote` closure may import nothing but its siblings (see
 * `test/browser.test.ts`), so a schema library is out; and the contract needs
 * only a handful of shapes. Each spec validates *and normalizes*: sets are
 * de-duplicated and sorted by code point, defaults are filled in. Normalized
 * arguments are what a request digest is taken over, so two requests that
 * differ only in set order, duplicates or spelled-out defaults hash the same.
 *
 * Refusals carry one of three codes:
 *
 * - `ORK_BAD_REQUEST` — not an object, or a key the contract does not know.
 * - `ORK_PRECONDITION_REQUIRED` — a required precondition field is missing.
 * - `ORK_VALIDATION` — everything else: wrong type, bad value, a known field
 *   the operation does not accept, an invalid combination.
 *
 * Each refusal names the field in `details.field`, so a client can point at
 * the input that was wrong rather than parse prose.
 */

import { OrkError } from '../types.js';
import { canonicalJson, compareCodePoints } from './canonical.js';

/** A contract refusal: code, message and machine-readable details. */
export class ContractError extends OrkError {
  constructor(
    message: string,
    code: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message, code);
    this.name = 'ContractError';
  }
}

export type Spec =
  | { kind: 'string'; pattern?: RegExp; nonblank?: boolean; nonempty?: boolean; describe?: string }
  | { kind: 'boolean' }
  | { kind: 'integer'; min: number; max: number }
  | { kind: 'enum'; values: readonly string[] }
  /** A nonempty set: duplicates removed, members sorted (numerically, else by code point). */
  | { kind: 'set'; of: Spec }
  /** An ordered list; order is meaning and is preserved. */
  | { kind: 'list'; of: Spec; nonempty?: boolean }
  /** A string-keyed map, e.g. a field-wise patch. */
  | { kind: 'record'; key: RegExp; value: Spec; nonempty?: boolean; reservedKeys?: readonly string[] }
  | { kind: 'object'; fields: Fields }
  | { kind: 'nullable'; of: Spec }
  /** Any value with a canonical JSON form. */
  | { kind: 'json' };

export interface Field {
  spec: Spec;
  /** Required unless a default is given. */
  required?: boolean;
  /** Missing → `ORK_PRECONDITION_REQUIRED` rather than `ORK_VALIDATION`. */
  precondition?: boolean;
  /** Filled into normalized output when the field is omitted. */
  default?: unknown;
  /** One line for documentation and MCP schema descriptions. */
  doc: string;
}

export type Fields = Readonly<Record<string, Field>>;

const invalid = (field: string, why: string): never => {
  throw new ContractError(`${field} ${why}`, 'ORK_VALIDATION', { field, reason: why });
};

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Validate and normalize one value against its spec. */
export function checkValue(spec: Spec, value: unknown, field: string, tolerant = false): unknown {
  switch (spec.kind) {
    case 'string': {
      if (typeof value !== 'string') return invalid(field, 'must be a string');
      if (spec.nonblank && value.trim() === '') return invalid(field, 'must not be blank');
      if (spec.nonempty && value === '') return invalid(field, 'must not be empty');
      if (spec.pattern && !spec.pattern.test(value)) {
        return invalid(field, `must be ${spec.describe ?? `a string matching ${spec.pattern}`}`);
      }
      return value;
    }
    case 'boolean':
      if (typeof value !== 'boolean') return invalid(field, 'must be a boolean');
      return value;
    case 'integer':
      if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
        return invalid(field, 'must be an integer');
      }
      if (value < spec.min || value > spec.max) {
        return invalid(field, `must be between ${spec.min} and ${spec.max}`);
      }
      return value;
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) {
        return invalid(field, `must be one of ${spec.values.join(' | ')}`);
      }
      return value;
    case 'set': {
      if (!Array.isArray(value)) return invalid(field, 'must be an array');
      if (value.length === 0) return invalid(field, 'must not be empty; omit it instead');
      const members = value.map((member, i) => checkValue(spec.of, member, `${field}[${i}]`, tolerant));
      const unique = [...new Set(members)];
      return unique.every((member) => typeof member === 'number')
        ? (unique as number[]).sort((a, b) => a - b)
        : unique.sort((a, b) => compareCodePoints(String(a), String(b)));
    }
    case 'list': {
      if (!Array.isArray(value)) return invalid(field, 'must be an array');
      if (spec.nonempty && value.length === 0) return invalid(field, 'must not be empty');
      return value.map((member, i) => checkValue(spec.of, member, `${field}[${i}]`, tolerant));
    }
    case 'record': {
      const proto = isObject(value) ? Object.getPrototypeOf(value) : undefined;
      if (proto !== Object.prototype && proto !== null) return invalid(field, 'must be a plain object');
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record);
      if (spec.nonempty && keys.length === 0) return invalid(field, 'must not be empty');
      const out: Record<string, unknown> = {};
      for (const key of keys.sort(compareCodePoints)) {
        if (spec.reservedKeys?.includes(key)) invalid(`${field}.${key}`, 'is a reserved key');
        if (!spec.key.test(key)) invalid(`${field}.${key}`, 'is not a valid key');
        // defineProperty, not assignment: `__proto__` must stay an ordinary key
        // if a key grammar ever admits it, never reach the prototype setter.
        Object.defineProperty(out, key, {
          value: checkValue(spec.value, record[key], `${field}.${key}`, tolerant),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return out;
    }
    case 'object':
      if (!isObject(value)) return invalid(field, 'must be an object');
      return checkFields(spec.fields, value, field, null, tolerant);
    case 'nullable':
      return value === null ? null : checkValue(spec.of, value, field, tolerant);
    case 'json':
      try {
        canonicalJson(value);
      } catch (err) {
        return invalid(field, `must be a JSON value (${(err as Error).message})`);
      }
      return value;
  }
}

/**
 * Validate an object against named fields: unknown keys refuse, required
 * fields must be present, defaults fill in. `known` names further keys the
 * contract recognizes but this object does not accept, so they refuse with a
 * validation error naming the operation instead of a bare "unknown key".
 *
 * `tolerant` is the consumer's mode, for documents a *newer* peer produced —
 * capabilities and answers, never requests. Unknown keys, at any depth of a
 * declared object shape, are dropped from the output instead of refused, so a
 * later v1 service can add a field without breaking an older client. Every
 * key the contract does know is still validated exactly as in strict mode:
 * tolerance never admits a malformed known field.
 */
export function checkFields(
  fields: Fields,
  input: Record<string, unknown>,
  where: string,
  known: { keys: ReadonlySet<string>; why: string } | null = null,
  tolerant = false,
): Record<string, unknown> {
  for (const key of Object.keys(input)) {
    if (Object.hasOwn(fields, key) || tolerant) continue;
    const field = where ? `${where}.${key}` : key;
    if (known?.keys.has(key)) invalid(field, known.why);
    throw new ContractError(`unknown field ${field}`, 'ORK_BAD_REQUEST', {
      field,
      reason: 'unknown field',
    });
  }
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    const name = where ? `${where}.${key}` : key;
    const value = Object.hasOwn(input, key) ? input[key] : undefined;
    if (value === undefined) {
      if (field.default !== undefined) {
        out[key] = field.default;
        continue;
      }
      if (field.precondition) {
        throw new ContractError(`${name} is required`, 'ORK_PRECONDITION_REQUIRED', {
          field: name,
          reason: 'missing precondition',
        });
      }
      if (field.required) invalid(name, 'is required');
      continue;
    }
    out[key] = checkValue(field.spec, value, name, tolerant);
  }
  return out;
}
