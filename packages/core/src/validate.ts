import { isUlid } from './ids.js';
import type { OrkConfig } from './config.js';
import { LEGACY_ARCHIVED_STATUS, statusNames } from './status.js';
import {
  CORE_KEYS,
  OrkValidationError,
  type EdgeSpec,
  type NodeFrontmatter,
  type NodeStatus,
} from './types.js';

const CORE_KEY_SET = new Set<string>(CORE_KEYS);

/**
 * Validate raw frontmatter against the closed core schema and the taxonomy
 * in config. Returns the typed frontmatter or throws OrkValidationError
 * with every problem found. Retype safety falls out for free: revalidating
 * with the target type enforces the target's full contract.
 */
export function validateFrontmatter(raw: Record<string, unknown>, config: OrkConfig): NodeFrontmatter {
  const problems: string[] = [];

  for (const key of Object.keys(raw)) {
    if (!CORE_KEY_SET.has(key)) {
      problems.push(`unknown frontmatter key '${key}' — the core schema is closed; use meta.${key}`);
    }
  }

  if (!isUlid(raw.id)) problems.push(`id must be a ULID, got ${JSON.stringify(raw.id)}`);

  const type = raw.type;
  let rule = undefined;
  if (typeof type !== 'string' || type.length === 0) {
    problems.push('type is required');
  } else {
    rule = config.types[type];
    if (!rule) {
      problems.push(
        `unknown type '${type}' (config.yml defines: ${Object.keys(config.types).join(', ')})`,
      );
    }
  }

  if (typeof raw.title !== 'string' || raw.title.trim().length === 0) {
    problems.push('title is required and must be a non-empty string');
  }

  // Status is checked against the node's own type, which is why a typo cannot
  // invent one and the message can list the legal names. A node carrying a name
  // its type does not declare is a per-node problem: reported here, collected by
  // the loader, and never silently defaulted to something plausible.
  //
  // TRANSITIONAL: `archived` is accepted on every type while archiving is still
  // a status write. It goes with the archived flag.
  const legal = statusNames(typeof type === 'string' ? type : '', config);
  const declared = typeof raw.status === 'string' && legal.includes(raw.status);
  if (!declared && raw.status !== LEGACY_ARCHIVED_STATUS) {
    problems.push(
      `status must be one of ${legal.join(' | ')}` +
        (typeof type === 'string' && type.length > 0 ? ` for type '${type}'` : '') +
        `, got ${JSON.stringify(raw.status)}`,
    );
  }

  if (raw.parent !== undefined && raw.parent !== null) {
    if (!isUlid(raw.parent)) {
      problems.push(`parent must be a ULID, got ${JSON.stringify(raw.parent)}`);
    } else if (raw.parent === raw.id) {
      // A self-parented node is absent from every rooted walk and wedges:
      // afterwards even archiving it trips patchNode's cycle guard.
      problems.push('parent is the node itself');
    }
  }

  const edges: EdgeSpec[] = [];
  if (raw.edges !== undefined && raw.edges !== null) {
    if (!Array.isArray(raw.edges)) {
      problems.push('edges must be a list');
    } else {
      raw.edges.forEach((edge, i) => {
        if (edge === null || typeof edge !== 'object' || Array.isArray(edge)) {
          problems.push(`edges[${i}] must be a mapping with 'to' and 'type'`);
          return;
        }
        const e = edge as Record<string, unknown>;
        const extra = Object.keys(e).filter((k) => k !== 'to' && k !== 'type');
        if (extra.length > 0) problems.push(`edges[${i}] has unknown keys: ${extra.join(', ')}`);
        if (!isUlid(e.to)) problems.push(`edges[${i}].to must be a ULID`);
        if (typeof e.type !== 'string' || !config.edgeTypes.includes(e.type)) {
          problems.push(
            `edges[${i}].type must be one of ${config.edgeTypes.join(' | ')}, got ${JSON.stringify(e.type)}`,
          );
        }
        if (isUlid(e.to) && e.to === raw.id) problems.push(`edges[${i}] is a self-edge`);
        edges.push({ to: e.to as string, type: e.type as string });
      });
      const seen = new Set<string>();
      for (const e of edges) {
        const key = `${e.type}→${e.to}`;
        if (seen.has(key)) problems.push(`duplicate edge ${key}`);
        seen.add(key);
      }
    }
  }

  if (raw.bindings !== undefined && raw.bindings !== null) {
    if (typeof raw.bindings !== 'object' || Array.isArray(raw.bindings)) {
      problems.push('bindings must be a mapping');
    } else {
      const allowed = new Set(rule?.bindings ?? []);
      for (const [key, value] of Object.entries(raw.bindings as Record<string, unknown>)) {
        if (!allowed.has(key)) {
          problems.push(
            `binding '${key}' is not valid for type '${String(type)}'` +
              (allowed.size ? ` (allowed: ${[...allowed].join(', ')})` : ' (no bindings allowed)'),
          );
          continue;
        }
        if (key === 'pr' && (!Number.isInteger(value) || (value as number) <= 0)) {
          problems.push(`bindings.pr must be a positive integer, got ${JSON.stringify(value)}`);
        }
        if (key === 'branch' && (typeof value !== 'string' || value.length === 0)) {
          problems.push(`bindings.branch must be a non-empty string`);
        }
      }
    }
  }

  if (raw.meta !== undefined && raw.meta !== null) {
    if (typeof raw.meta !== 'object' || Array.isArray(raw.meta)) {
      problems.push('meta must be a mapping');
    }
  }

  if (problems.length > 0) throw new OrkValidationError(problems);

  const fm: NodeFrontmatter = {
    id: raw.id as string,
    type: type as string,
    title: (raw.title as string).trim(),
    status: raw.status as NodeStatus,
  };
  if (raw.parent !== undefined && raw.parent !== null) fm.parent = raw.parent as string;
  if (edges.length > 0) fm.edges = edges;
  if (raw.bindings && Object.keys(raw.bindings as object).length > 0) {
    fm.bindings = raw.bindings as NodeFrontmatter['bindings'];
  }
  if (raw.meta && Object.keys(raw.meta as object).length > 0) {
    fm.meta = raw.meta as Record<string, unknown>;
  }
  return fm;
}
