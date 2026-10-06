import * as YAML from 'yaml';

import type { OrkConfig } from './config.js';
import { DEFAULT_CONFIG_YML } from './defaults.js';
import { canonicalJson } from './remote/canonical.js';
import { TYPE_NAME_RE } from './remote/patterns.js';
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

/** The scaffold source as a detached `name: rule` pair, ready to be inserted. */
function scaffoldPair(name: string): YAML.Pair<YAML.Scalar<string>, unknown> {
  const doc = YAML.parseDocument(scaffoldSource(name));
  const contents = doc.contents;
  if (!YAML.isMap(contents)) throw new OrkError('scaffold block did not parse', 'ORK_CONFIG');
  return contents.items[0] as YAML.Pair<YAML.Scalar<string>, unknown>;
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
export type TypeSource = 'seed' | 'scaffold';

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
 * This function does not validate. The caller runs `parseConfig` over `text`
 * before anything is written — a block that fails validation must never land.
 */
export function addTypesToConfig(
  configText: string,
  names: Iterable<string>,
  seedText: string = DEFAULT_CONFIG_YML,
): ConfigAddResult {
  const doc = YAML.parseDocument(configText);
  const types = typesMap(doc, 'config.yml');
  const added: TypeAddition[] = [];
  const present: string[] = [];
  const asked = new Set<string>();

  for (const name of names) {
    if (!TYPE_NAME_RE.test(name)) {
      throw new OrkError(
        `'${name}' is not a usable type name — lowercase letters, digits and dashes, starting with a letter`,
        'ORK_VALIDATION',
      );
    }
    if (asked.has(name)) continue;
    asked.add(name);
    if (pairNamed(types, name)) {
      present.push(name);
      continue;
    }
    // Parsed fresh here rather than once outside the loop: the pair is about
    // to become part of the config document, and a seed document handed the
    // same node twice would be two documents sharing one subtree.
    const seedPair = pairNamed(typesMap(YAML.parseDocument(seedText), 'seed config'), name);
    const source: TypeSource = seedPair ? 'seed' : 'scaffold';
    const insert = seedPair ?? scaffoldPair(name);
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
