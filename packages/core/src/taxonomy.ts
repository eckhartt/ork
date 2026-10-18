import * as YAML from 'yaml';

import type { OrkConfig } from './config.js';
import { DEFAULT_CONFIG_YML } from './defaults.js';
import { canonicalJson } from './remote/canonical.js';
import { TYPE_NAME_RE } from './remote/patterns.js';
import { STATUS_CATEGORIES, type StatusDecl } from './status.js';
import { OrkError } from './types.js';

/**
 * Taxonomy evolution: getting a type onto a data branch that was seeded before
 * that type existed.
 *
 * Node types are data, written once at `ork init` from `DEFAULT_CONFIG_YML`.
 * When the seed gains a type — `diagram` did — every repo initialized before
 * that stays behind, and the only fix used to be hand-editing `config.yml`
 * inside the hidden worktree. That is surgery: the indentation is load-bearing,
 * the category names are validated, and the skills gated on a type name (see
 * the vendored-skill gate in the CLI) go on silently installing less.
 *
 * This is not a format migration. `migrate` rewrites the shape of the data;
 * adopting a seed type adds one block to a branch that is already current.
 *
 * The edit is made on a parsed `YAML.Document` rather than by appending text,
 * so the comments explaining the taxonomy survive, key order survives, and a
 * `types:` mapping that is not the last key in the file is not a special case.
 * The one thing re-emission does not preserve is hand alignment inside flow
 * collections (`{ name: todo,    category: todo }` comes back single-spaced) —
 * the same trade `mergeConfig` documents, and the reason the emit options
 * below match the seed's style as closely as the emitter allows.
 */

/**
 * What a type may be called. Every seed type is a lowercase word, and a type
 * name is an argument to `ork create`, a YAML key, and a literal in generated
 * skill markdown — so the set stays narrow enough that none of those three has
 * to quote it.
 */
export { TYPE_NAME_RE };

/**
 * No line wrapping: the comments in this file are prose and wrap themselves,
 * and a rewrapped taxonomy header would be a diff nobody asked for. The
 * emitter's flow-collection padding is left at its default because that is
 * what the seed's status lists are written with — `{ name: todo, category:
 * todo }` — and those outnumber everything else in the file.
 */
const EMIT: YAML.ToStringOptions = { lineWidth: 0 };

/**
 * The rule a type gets when the seed has never heard of its name: the smallest
 * block `parseConfig` accepts that still counts as work. No bindings, no
 * worktree, no session profile — the caller is shown this text and expected to
 * edit it into whatever the type actually is.
 *
 * Written unaligned on purpose: this is exactly what re-emission produces, so
 * the block the command prints is the block that lands in the file.
 */
function scaffoldSource(name: string): string {
  return `${name}:
  # Added by \`ork config add-type\` — the seed taxonomy has no opinion about
  # this type. This is the smallest rule that is still takeable work: no
  # bindings, no worktree, no session profile. Edit it to say what it is for.
  statuses:
    - { name: todo, category: todo }
    - { name: active, category: active }
    - { name: done, category: done }
    - { name: dropped, category: dropped }
  actionable: true
`;
}

/**
 * The rule a type gets when its author declared the statuses: the scaffold's
 * shape with their list in place of the default lifecycle, in the order given
 * — the first is where a new node starts. `actionable` only when a status is
 * in the todo category, because that is the state takeable work is taken
 * from and `parseConfig` refuses an actionable type without one: a `memory`
 * that is `active | superseded | retired` is a record, not work.
 *
 * Status names are held to the type-name grammar (checked before this runs),
 * so they sit in the flow mappings unquoted exactly as the seed's do.
 */
function declaredSource(name: string, statuses: readonly StatusDecl[]): string {
  const lines = statuses.map((s) => `    - { name: ${s.name}, category: ${s.category} }`).join('\n');
  const actionable = statuses.some((s) => s.category === 'todo') ? '  actionable: true\n' : '';
  return `${name}:
  # Added by \`ork config add-type\` with declared statuses — the seed taxonomy
  # has no opinion about this type. No bindings, no worktree, no session
  # profile. Edit it to say what it is for.
  statuses:
${lines}
${actionable}`;
}

/** A rule source as a detached `name: rule` pair, ready to be inserted. */
function pairOf(source: string): YAML.Pair<YAML.Scalar<string>, unknown> {
  const doc = YAML.parseDocument(source);
  const contents = doc.contents;
  if (!YAML.isMap(contents)) throw new OrkError('scaffold block did not parse', 'ORK_CONFIG');
  return contents.items[0] as YAML.Pair<YAML.Scalar<string>, unknown>;
}

/** The scaffold source as a detached `name: rule` pair, ready to be inserted. */
function scaffoldPair(name: string): YAML.Pair<YAML.Scalar<string>, unknown> {
  return pairOf(scaffoldSource(name));
}

/**
 * The statuses a type is declared with, refused before anything is built from
 * them: at least one, each named in the type-name grammar (a status name is an
 * argument to `ork status` and a literal in the block this writes), each in a
 * real category, no name twice.
 */
function checkDeclaredStatuses(type: string, statuses: readonly StatusDecl[]): void {
  const refuse = (why: string): never => {
    throw new OrkError(`the statuses declared for ${type} ${why}`, 'ORK_VALIDATION');
  };
  if (statuses.length === 0) refuse('are empty — a type with no status has no lifecycle');
  const seen = new Set<string>();
  for (const status of statuses) {
    if (typeof status.name !== 'string' || !TYPE_NAME_RE.test(status.name)) {
      refuse(`name '${String(status.name)}', which is not a usable status name — lowercase letters, digits and dashes, starting with a letter`);
    }
    if (!STATUS_CATEGORIES.includes(status.category)) {
      refuse(`put ${status.name} in '${String(status.category)}', which is not one of ${STATUS_CATEGORIES.join(' | ')}`);
    }
    if (seen.has(status.name)) refuse(`name ${status.name} twice — a status name appears once per type`);
    seen.add(status.name);
  }
}

function typesMap(doc: YAML.Document, what: string): YAML.YAMLMap<YAML.Scalar<string>, unknown> {
  const types = doc.get('types');
  if (!YAML.isMap(types)) {
    throw new OrkError(`${what} has no types mapping`, 'ORK_CONFIG');
  }
  return types as YAML.YAMLMap<YAML.Scalar<string>, unknown>;
}

function pairNamed(
  map: YAML.YAMLMap<YAML.Scalar<string>, unknown>,
  name: string,
): YAML.Pair<YAML.Scalar<string>, unknown> | undefined {
  return map.items.find((item) => String(item.key.value) === name);
}

/** The type names a config text declares, in file order. */
export function typeNamesIn(configText: string): string[] {
  const doc = YAML.parseDocument(configText);
  return typesMap(doc, 'config.yml').items.map((item) => String(item.key.value));
}

/** The type names the seed taxonomy declares — what a fresh `ork init` writes. */
export function seedTypeNames(seedText: string = DEFAULT_CONFIG_YML): string[] {
  return typeNamesIn(seedText);
}

/**
 * Seed types this config is missing, in seed order. The diff `adopt` walks.
 */
export function missingSeedTypes(
  have: Iterable<string>,
  seedText: string = DEFAULT_CONFIG_YML,
): string[] {
  const present = new Set(have);
  return seedTypeNames(seedText).filter((name) => !present.has(name));
}

/** Where one added type's block came from. */
export type TypeSource = 'seed' | 'scaffold' | 'declared';

/**
 * The statuses an addition declares, by type name, each list in declaration
 * order. A name with no entry gets the seed block or the scaffold as before.
 */
export type DeclaredStatuses = Readonly<Record<string, readonly StatusDecl[]>>;

export interface TypeAddition {
  name: string;
  source: TypeSource;
  /** The block as it lands in config.yml, indented as it sits under `types:`. */
  block: string;
}

export interface ConfigAddResult {
  /** The whole config file, with the additions. Unchanged text if none. */
  text: string;
  added: TypeAddition[];
  /** Names asked for that the config already declared — the no-op set. */
  present: string[];
}

/** One type's block, rendered exactly as `addTypesToConfig` will write it. */
function blockOf(pair: YAML.Pair<YAML.Scalar<string>, unknown>): string {
  const doc = new YAML.Document(new YAML.YAMLMap());
  (doc.contents as YAML.YAMLMap).items.push(pair);
  return doc
    .toString(EMIT)
    .replace(/[ \t]*$/gm, '')
    .replace(/\s+$/, '')
    .replace(/^(?=.)/gm, '  ');
}

/**
 * Add type blocks to a config document's text.
 *
 * A name the seed declares is adopted **verbatim** — the seed's own pair, its
 * explanatory comment included — because the vendored skills gate on seed type
 * names literally and a near-miss is a type that looks right and installs
 * nothing. Any other name gets the scaffold.
 *
 * A name the config already has is a no-op, reported in `present` rather than
 * raised: the adopt loop is built on that, and overwriting would silently
 * revert a type somebody customised.
 *
 * `statuses` declares a type's own lifecycle: a name with an entry gets the
 * scaffold's shape with exactly those statuses, the first its default. A
 * declaration is a statement about what the type *is*, so it is never a
 * no-op: one naming a type the config already has is refused as the change
 * to an existing rule it would be — the same refusal `assertTaxonomyAddition`
 * makes on the server, made here so the local path refuses it too — and one
 * naming a seed type is refused because a seed type is adopted verbatim. A
 * declaration for a name not being added is refused rather than ignored.
 *
 * This function does not validate. The caller runs `parseConfig` over `text`
 * before anything is written — a block that fails validation must never land.
 */
export function addTypesToConfig(
  configText: string,
  names: Iterable<string>,
  seedText: string = DEFAULT_CONFIG_YML,
  statuses: DeclaredStatuses = {},
): ConfigAddResult {
  const doc = YAML.parseDocument(configText);
  const types = typesMap(doc, 'config.yml');
  const added: TypeAddition[] = [];
  const present: string[] = [];
  const asked = new Set<string>();
  const list = [...names];
  for (const name of Object.keys(statuses)) {
    if (!list.includes(name)) {
      throw new OrkError(`statuses are declared for ${name}, which is not one of the types being added`, 'ORK_VALIDATION');
    }
  }

  for (const name of list) {
    if (!TYPE_NAME_RE.test(name)) {
      throw new OrkError(
        `'${name}' is not a usable type name — lowercase letters, digits and dashes, starting with a letter`,
        'ORK_VALIDATION',
      );
    }
    if (asked.has(name)) continue;
    asked.add(name);
    const declared = Object.hasOwn(statuses, name) ? statuses[name]! : undefined;
    if (pairNamed(types, name)) {
      if (declared !== undefined) {
        throw new OrkError(
          `the resulting taxonomy is not an addition: type ${name} is already declared, and its statuses cannot be changed`,
          'ORK_VALIDATION',
        );
      }
      present.push(name);
      continue;
    }
    // Parsed fresh here rather than once outside the loop: the pair is about
    // to become part of the config document, and a seed document handed the
    // same node twice would be two documents sharing one subtree.
    const seedPair = pairNamed(typesMap(YAML.parseDocument(seedText), 'seed config'), name);
    if (seedPair && declared !== undefined) {
      throw new OrkError(
        `${name} is a seed type — it is adopted with the seed's own statuses; add it without declaring any`,
        'ORK_VALIDATION',
      );
    }
    if (declared !== undefined) checkDeclaredStatuses(name, declared);
    const source: TypeSource = seedPair ? 'seed' : declared !== undefined ? 'declared' : 'scaffold';
    const insert = seedPair ?? (declared !== undefined ? pairOf(declaredSource(name, declared)) : scaffoldPair(name));
    types.items.push(insert);
    added.push({ name, source, block: blockOf(insert) });
  }

  if (added.length === 0) return { text: configText, added, present };
  const text = doc.toString(EMIT);
  return { text: text.endsWith('\n') ? text : text + '\n', added, present };
}

/**
 * The commit subject and body for one addition. Kept beside the edit so the
 * message and the change cannot describe different things.
 */
export function addTypeCommitMessage(added: readonly TypeAddition[]): string {
  const names = added.map((a) => a.name);
  const subject =
    names.length === 1 ? `config: add type ${names[0]}` : `config: add types ${names.join(', ')}`;
  const body = added.map((a) =>
    a.source === 'seed'
      ? `${a.name} adopted verbatim from the seed taxonomy.`
      : a.source === 'declared'
        ? `${a.name} added with its declared statuses.`
        : `${a.name} scaffolded as plain takeable work — edit the block to suit.`,
  );
  return `${subject}\n\n${body.join('\n')}\n`;
}

/**
 * The names an addition's commit subject (`addTypeCommitMessage`'s first
 * line) says were added, provided `after` — the committed configuration —
 * ends with exactly those types in that order; otherwise null. What a restart
 * reconciler reads a committed server addition back as.
 */
export function committedTypeAddition(subject: string, after: string): string[] | null {
  const match = /^config: add types? (.+)$/.exec(subject);
  if (match === null) return null;
  const names = match[1]!.split(', ');
  if (names.length === 0 || !names.every((name) => TYPE_NAME_RE.test(name))) return null;
  if (addTypeCommitMessage(names.map((name) => ({ name, source: 'seed', block: '' }))).split('\n', 1)[0] !== subject) return null;
  const declared = typeNamesIn(after);
  const tail = declared.slice(declared.length - names.length);
  return new Set(declared).size === declared.length && tail.join('\0') === names.join('\0') ? names : null;
}

/**
 * The resulting-taxonomy rule a server addition is held to, beyond parsing:
 * an addition only adds. Every type the configuration already declared keeps
 * exactly its rule — status names and categories, freeze and app-authored
 * behaviour included — and the edge types are unchanged, so adding a type can
 * never thaw a frozen decision, make an app-authored record editable or
 * invalidate a node that loads today. The new types are exactly `added`.
 */
export function assertTaxonomyAddition(current: OrkConfig, next: OrkConfig, added: readonly string[]): void {
  const refuse = (why: string): never => {
    throw new OrkError(`the resulting taxonomy is not an addition: ${why}`, 'ORK_VALIDATION');
  };
  const same = (a: unknown, b: unknown): boolean => canonicalJson(JSON.parse(JSON.stringify(a ?? null))) === canonicalJson(JSON.parse(JSON.stringify(b ?? null)));
  if (!same(current.edgeTypes, next.edgeTypes)) refuse('the edge types changed');
  for (const name of Object.keys(current.types)) {
    if (!Object.hasOwn(next.types, name)) refuse(`type ${name} is gone`);
    if (!same(current.types[name], next.types[name])) refuse(`type ${name}'s rule changed`);
  }
  const fresh = Object.keys(next.types).filter((name) => !Object.hasOwn(current.types, name));
  if (fresh.length !== added.length || fresh.some((name) => !added.includes(name))) refuse('the added types are not the ones asked for');
}
