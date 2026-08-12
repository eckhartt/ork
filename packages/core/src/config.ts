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
  /**
   * `meta:` keys the canvas draws on this type's cards, in this order.
   *
   * `meta:` is the one open surface in the schema, which has always meant that
   * whatever a repo keeps there is invisible on the canvas — every UI reader is
   * a closed set of core fields. This is the general answer rather than another
   * special case: a repo says which of its own keys are worth a chip and the
   * canvas draws whichever of them a node actually carries. Absent is no chips,
   * which is every existing config.
   */
  chips?: string[];
}

export interface OrkConfig {
  edgeTypes: string[];
  types: Record<string, TypeRule>;
}

const BOOLEAN_FIELDS = ['worktree', 'freezeAtDone', 'humanAuthored', 'mandatoryContext'] as const;
const STRING_LIST_FIELDS = ['skills', 'allowedTools', 'disallowedTools'] as const;
const PERMISSION_MODES = ['default', 'acceptEdits', 'readOnly'] as const;

/**
 * YAML 1.2 parses these as strings, not booleans. A rule written
 * `freezeAtDone: no` would otherwise be the truthy string 'no' and silently
 * turn the setting ON, so they get a message that names the trap.
 */
const YAML_11_BOOLEANS = new Set(['yes', 'no', 'on', 'off']);

function badField(path: string, value: unknown, expected: string): never {
  const hint =
    typeof value === 'string' && YAML_11_BOOLEANS.has(value.toLowerCase())
      ? ` — YAML 1.2 reads ${JSON.stringify(value)} as a string, write literal true or false`
      : '';
  throw new OrkError(
    `config.yml: ${path} must be ${expected}, got ${JSON.stringify(value)}${hint}`,
    'ORK_CONFIG',
  );
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);
}

function checkSession(path: string, value: unknown): void {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    badField(path, value, 'a mapping');
  }
  const session = value as Record<string, unknown>;
  if (typeof session.prompt !== 'string' || session.prompt.length === 0) {
    badField(`${path}.prompt`, session.prompt, 'a prompt filename under prompts/');
  }
  if (
    session.closeTemplate !== undefined &&
    session.closeTemplate !== null &&
    (typeof session.closeTemplate !== 'string' || session.closeTemplate.length === 0)
  ) {
    badField(`${path}.closeTemplate`, session.closeTemplate, 'a template filename under prompts/');
  }
  for (const field of STRING_LIST_FIELDS) {
    const list = session[field];
    if (list === undefined || list === null) continue;
    if (!isStringList(list)) badField(`${path}.${field}`, list, 'a list of strings');
  }
  const mode = session.permissionMode;
  if (mode !== undefined && mode !== null && !PERMISSION_MODES.includes(mode as never)) {
    badField(`${path}.permissionMode`, mode, `one of ${PERMISSION_MODES.join(' | ')}`);
  }
}

/**
 * Field-level validation of one type rule. Everything downstream reads these
 * as their declared types, so a blind cast here turns a typo into behavior:
 * `bindings: pr` (a scalar, not a list) becomes the string 'pr', which the
 * frontmatter validator then iterates character by character.
 */
function checkTypeRule(name: string, rule: Record<string, unknown>): void {
  const at = (field: string) => `types.${name}.${field}`;

  for (const field of BOOLEAN_FIELDS) {
    const value = rule[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'boolean') badField(at(field), value, 'a boolean');
  }

  const bindings = rule.bindings;
  if (bindings !== undefined && bindings !== null && !isStringList(bindings)) {
    badField(at('bindings'), bindings, 'a list of binding key strings, e.g. [pr, branch]');
  }

  // Same trap as `bindings`: `chips: claimed` is the string 'claimed', which a
  // blind cast turns into the seven single-letter meta keys c, l, a, i, m, e, d.
  const chips = rule.chips;
  if (chips !== undefined && chips !== null && !isStringList(chips)) {
    badField(at('chips'), chips, 'a list of meta key strings, e.g. [ticket, claimed]');
  }

  const contextWeight = rule.contextWeight;
  if (contextWeight !== undefined && contextWeight !== null && !Number.isFinite(contextWeight)) {
    badField(at('contextWeight'), contextWeight, 'a number');
  }

  const traversal = rule.traversal;
  if (traversal !== undefined && traversal !== null) {
    if (typeof traversal !== 'object' || Array.isArray(traversal)) {
      badField(at('traversal'), traversal, 'a mapping of edge type to weight');
    }
    for (const [edge, weight] of Object.entries(traversal as Record<string, unknown>)) {
      if (!Number.isFinite(weight)) badField(at(`traversal.${edge}`), weight, 'a number');
    }
  }

  if (rule.session !== undefined && rule.session !== null) checkSession(at('session'), rule.session);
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
    if (rule !== null) checkTypeRule(name, rule as Record<string, unknown>);
    normalized[name] = (rule ?? {}) as TypeRule;
  }
  return { edgeTypes: edgeTypes as string[], types: normalized };
}
