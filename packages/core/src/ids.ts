import { ulid, decodeTime } from 'ulid';
import { NODE_ID_RE } from './remote/patterns.js';

/** The remote contract's node-ID grammar, so both sides accept the same IDs. */
const ULID_RE = NODE_ID_RE;

export function newUlid(): string {
  return ulid();
}

export function isUlid(value: unknown): value is string {
  return typeof value === 'string' && ULID_RE.test(value);
}

/** Creation time is encoded in the ULID; there is no `created:` field anywhere. */
export function ulidTime(id: string): Date {
  return new Date(decodeTime(id));
}

/**
 * Slug for the node filename. Frozen at creation, never renamed —
 * slug rot is accepted in exchange for zero path churn.
 */
export function slugify(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'node';
}
