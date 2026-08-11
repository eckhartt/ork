import * as YAML from 'yaml';
import { OrkError } from './types.js';

/**
 * Type config is the session dispatch table and the behavioral contract
 * for each node type. It lives on the data branch (config.yml) so that a
 * taxonomy change and the node retyping it requires are one atomic commit.
 */

export interface SessionProfile {
  /** Prompt template filename under prompts/. */
  prompt: string;
  /** Skill names to install into the session workspace. */
  skills?: string[];
  /** Tool permission envelope. */
  permissionMode?: 'default' | 'acceptEdits' | 'readOnly';
  allowedTools?: string[];
  disallowedTools?: string[];
  /** Close-out summary template filename under prompts/. */
  closeTemplate?: string;
}

export interface TypeRule {
  /** Binding keys this type may carry. Absent/empty = no bindings allowed. */
  bindings?: string[];
  /** Present iff this type spawns sessions. */
  session?: SessionProfile;
  /** Does this type get a git worktree when a session spawns? */
  worktree?: boolean;
  /** Body/frontmatter freeze when status reaches done (decision). */
  freezeAtDone?: boolean;
  /** false for app-generated types (session records). */
  humanAuthored?: boolean;
  /** Edge types the planner traverses from this type, with weights 0..1. */
  traversal?: Record<string, number>;
  /** Weight of this node type when pulled in as context; 1 + mandatory for decisions. */
  contextWeight?: number;
  /** Accepted decisions in lineage are near-obligatory context. */
  mandatoryContext?: boolean;
}

export interface OrkConfig {
  edgeTypes: string[];
  types: Record<string, TypeRule>;
}

export function parseConfig(yamlText: string): OrkConfig {
  let raw: unknown;
  try {
    raw = YAML.parse(yamlText);
  } catch (err) {
    throw new OrkError(`config.yml is not valid YAML: ${(err as Error).message}`, 'ORK_CONFIG');
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OrkError('config.yml must be a YAML mapping', 'ORK_CONFIG');
  }
  const cfg = raw as Record<string, unknown>;
  const edgeTypes = cfg.edgeTypes;
  if (
    !Array.isArray(edgeTypes) ||
    edgeTypes.length === 0 ||
    !edgeTypes.every((e) => typeof e === 'string' && e.length > 0)
  ) {
    throw new OrkError('config.yml: edgeTypes must be a non-empty list of strings', 'ORK_CONFIG');
  }
  const types = cfg.types;
  if (types === null || typeof types !== 'object' || Array.isArray(types)) {
    throw new OrkError('config.yml: types must be a mapping', 'ORK_CONFIG');
  }
  if (Object.keys(types as object).length === 0) {
    throw new OrkError('config.yml: at least one node type is required', 'ORK_CONFIG');
  }
  for (const [name, rule] of Object.entries(types as Record<string, unknown>)) {
    if (rule !== null && (typeof rule !== 'object' || Array.isArray(rule))) {
      throw new OrkError(`config.yml: types.${name} must be a mapping`, 'ORK_CONFIG');
    }
  }
  // Normalize nulls (YAML `foo:` with no value) to empty rules.
  const normalized: Record<string, TypeRule> = {};
  for (const [name, rule] of Object.entries(types as Record<string, unknown>)) {
    normalized[name] = (rule ?? {}) as TypeRule;
  }
  return { edgeTypes: edgeTypes as string[], types: normalized };
}
