import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as YAML from 'yaml';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../src/config.js';
import { DEFAULT_CONFIG_YML } from '../src/defaults.js';
import { git } from '../src/git.js';
import { parseOperationMarker, type OperationIdentity } from '../src/operationMarker.js';
import { ABSENT_OBJECT_VERSION } from '../src/remote/canonical.js';
import { configVersionOf, isLayoutDocument, layoutVersionOf } from '../src/remote/versions.js';
import { OrkStore, type ServerArtifactResult, type ServerMutationOutcome } from '../src/store.js';
import { assertTaxonomyAddition, committedTypeAddition, typeNamesIn } from '../src/taxonomy.js';
import type { OrkError } from '../src/types.js';

/**
 * The store's server seam for taxonomy additions and graph-owned layout
 * (ticket `01M44WR8TY`): whole-artifact writes compared against the version
 * the caller read, validated before a byte is written, committed as one file
 * with the operation marker. Disposable repositories only.
 */

let repo: string;
let store: OrkStore;

/** Does this machine's temporary directory fold case? Probed once, in a directory of its own. */
const CASE_INSENSITIVE = (() => {
  const dir = mkdtempSync(join(tmpdir(), 'ork-case-probe-'));
  try {
    writeFileSync(join(dir, 'probe'), '');
    return existsSync(join(dir, 'PROBE'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

beforeEach(async () => {
  repo = await mkdtemp(join(tmpdir(), 'ork-artifact-seam-'));
  await git(repo, 'init', '-b', 'main');
  await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
  await OrkStore.init(repo);
  store = await OrkStore.open(repo);
});

afterEach(async () => {
  await rm(repo, { recursive: true, force: true });
});

function op(operation: string): OperationIdentity {
  return {
    operationId: randomUUID(),
    operation,
    actorId: 'actor-fixture',
    generation: `gen-${randomBytes(32).toString('hex')}`,
    requestDigest: `sha256:${randomBytes(32).toString('hex')}`,
  };
}

const data = (...args: string[]) => git(store.dataDir, ...args);
const commitCount = async () => Number(await data('rev-list', '--count', 'HEAD'));
const configText = () => readFile(join(store.dataDir, 'config.yml'), 'utf8');
const currentConfigVersion = async () => configVersionOf(parseConfig(await configText()));

function committed(o: ServerMutationOutcome<ServerArtifactResult>): ServerArtifactResult {
  if (o.outcome !== 'committed') throw new Error(`expected committed, got ${o.outcome}: ${(o as { error?: Error }).error?.message}`);
  return o.result;
}

function refusedWith(o: ServerMutationOutcome<ServerArtifactResult>): string {
  if (o.outcome !== 'precommit-failure') throw new Error(`expected precommit-failure, got ${o.outcome}`);
  return (o.error as OrkError).code;
}

/** The seed taxonomy as an older branch would carry it, without some types. */
function seedWithout(...names: string[]): string {
  const doc = YAML.parseDocument(DEFAULT_CONFIG_YML);
  for (const name of names) (doc.get('types') as YAML.YAMLMap).delete(name);
  return doc.toString({ lineWidth: 0 });
}

/** Commit a hand-made change on the data branch, as an older build or a person once did. */
async function handCommit(file: string, content: string): Promise<void> {
  await writeFile(join(store.dataDir, file), content);
  await data('add', '-A');
  await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', `hand: ${file}`);
  await store.invalidate();
}

describe('server taxonomy additions', () => {
  it('adds named types in one marked commit of config.yml, validated, and the store uses them at once', async () => {
    const before = await currentConfigVersion();
    const head = await data('rev-parse', 'HEAD');
    const result = committed(await store.serverAddTypes(['widget', 'gadget'], before, op('addTypes')));
    const after = await currentConfigVersion();
    expect(result).toEqual({ added: ['widget', 'gadget'], configVersion: after });
    expect(after).not.toBe(before);
    expect(await data('show', '--name-only', '--format=%s', 'HEAD')).toBe('config: add types widget, gadget\n\nconfig.yml');
    expect(parseOperationMarker(await data('log', '-1', '--format=%B'))).toMatchObject({ operation: 'addTypes', parentRevision: head, affectedIds: [], reservedIds: [] });
    expect(typeNamesIn(await configText()).slice(-2)).toEqual(['widget', 'gadget']);
    // The configuration this store holds moved with the commit: the new type is usable without reopening.
    expect((await store.createNode({ type: 'widget', title: 'A widget' })).fm.type).toBe('widget');
  });

  it('adopts every missing seed type verbatim against the version read', async () => {
    await handCommit('config.yml', seedWithout('diagram', 'research'));
    const before = await currentConfigVersion();
    const result = committed(await store.serverAdoptSeedTypes(before, op('adoptSeedTypes')));
    expect((result as { added: string[] }).added).toEqual(['research', 'diagram']);
    expect(parseConfig(await configText()).types.diagram).toEqual(parseConfig(DEFAULT_CONFIG_YML).types.diagram);
    expect(await data('log', '-1', '--format=%s')).toBe('config: add types research, diagram');
    // Read back exactly as restart reconciliation reads it.
    expect(committedTypeAddition('config: add types research, diagram', await configText())).toEqual(['research', 'diagram']);
  });

  it('present names and nothing missing are no-ops: no commit, the unchanged revision and version', async () => {
    const version = await currentConfigVersion();
    const count = await commitCount();
    const head = await data('rev-parse', 'HEAD');
    for (const outcome of [
      await store.serverAddTypes(['feature', 'decision'], version, op('addTypes')),
      await store.serverAdoptSeedTypes(version, op('adoptSeedTypes')),
    ]) {
      expect(outcome).toMatchObject({ outcome: 'noop', changed: false, revision: head, result: { added: [], configVersion: version } });
    }
    expect(await commitCount()).toBe(count);
  });

  it('adds a type with its declared statuses: exactly those, in order, the first a new node\'s status', async () => {
    const before = await currentConfigVersion();
    const memory = [
      { name: 'active', category: 'active' },
      { name: 'superseded', category: 'done' },
      { name: 'retired', category: 'dropped' },
    ] as const;
    const result = committed(await store.serverAddTypes(['memory'], before, op('addTypes'), { memory }));
    expect(result).toEqual({ added: ['memory'], configVersion: await currentConfigVersion() });
    expect(await data('log', '-1', '--format=%s')).toBe('config: add type memory');
    expect(parseConfig(await configText()).types.memory?.statuses).toEqual(memory);
    // Read back exactly as restart reconciliation reads it.
    expect(committedTypeAddition('config: add type memory', await configText())).toEqual(['memory']);
    const node = await store.createNode({ type: 'memory', title: 'Nick prefers short answers' });
    expect(node.fm.status).toBe('active');
    expect((await store.setStatus(node.fm.id, 'superseded')).fm.status).toBe('superseded');

    // A declaration naming a type that now exists refuses, writes nothing — even the same one.
    const count = await commitCount();
    const version = await currentConfigVersion();
    expect(refusedWith(await store.serverAddTypes(['memory'], version, op('addTypes'), { memory }))).toBe('ORK_VALIDATION');
    expect(refusedWith(await store.serverAddTypes(['feature'], version, op('addTypes'), { feature: memory }))).toBe('ORK_VALIDATION');
    expect(await commitCount()).toBe(count);
    expect(await data('status', '--porcelain')).toBe('');
    // Named without one, it is the no-op it always was.
    expect(await store.serverAddTypes(['memory'], version, op('addTypes'))).toMatchObject({ outcome: 'noop', changed: false });
  });

  it('a stale configuration version refuses, even for a would-be no-op, and writes nothing', async () => {
    const count = await commitCount();
    expect(refusedWith(await store.serverAddTypes(['widget'], ABSENT_OBJECT_VERSION, op('addTypes')))).toBe('ORK_OBJECT_CONFLICT');
    expect(refusedWith(await store.serverAdoptSeedTypes(ABSENT_OBJECT_VERSION, op('adoptSeedTypes')))).toBe('ORK_OBJECT_CONFLICT');
    expect(await commitCount()).toBe(count);
    expect(await data('status', '--porcelain')).toBe('');
  });

  it('an invalid name or a resulting taxonomy that does not validate refuses as validation, leaving the tree clean', async () => {
    const version = await currentConfigVersion();
    expect(refusedWith(await store.serverAddTypes(['Not A Type'], version, op('addTypes')))).toBe('ORK_VALIDATION');
    // A configuration the branch holds that does not parse is never extended.
    await writeFile(join(store.dataDir, 'config.yml'), `${await configText()}\nbroken: [unclosed\n`);
    await data('add', '-A');
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'hand: broken config');
    expect(refusedWith(await store.serverAddTypes(['widget'], ABSENT_OBJECT_VERSION, op('addTypes')))).toBe('ORK_VALIDATION');
    expect(await data('status', '--porcelain')).toBe('');
  });

  it('a symlinked config.yml is not followed', async () => {
    const outside = join(repo, 'outside.yml');
    await writeFile(outside, DEFAULT_CONFIG_YML);
    await rm(join(store.dataDir, 'config.yml'));
    await symlink(outside, join(store.dataDir, 'config.yml'));
    await data('add', '-A');
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'hand: link');
    expect(refusedWith(await store.serverAddTypes(['widget'], configVersionOf(parseConfig(DEFAULT_CONFIG_YML)), op('addTypes')))).toBe('ORK_VALIDATION');
    expect(await readFile(outside, 'utf8')).toBe(DEFAULT_CONFIG_YML);
  });

  it('an addition only adds: a changed existing rule, edge set or extra type refuses', () => {
    const current = parseConfig(DEFAULT_CONFIG_YML);
    const next = parseConfig(DEFAULT_CONFIG_YML);
    expect(() => assertTaxonomyAddition(current, next, [])).not.toThrow();
    const thawed = structuredClone(next);
    thawed.types.decision = { ...thawed.types.decision!, freezeAtTerminal: false, freezeAtDone: false };
    expect(() => assertTaxonomyAddition(current, thawed, [])).toThrow(/decision's rule changed/);
    const authored = structuredClone(next);
    authored.types.session = { ...authored.types.session!, humanAuthored: true };
    expect(() => assertTaxonomyAddition(current, authored, [])).toThrow(/session's rule changed/);
    const edges = structuredClone(next);
    edges.edgeTypes = [...edges.edgeTypes, 'mentions'];
    expect(() => assertTaxonomyAddition(current, edges, [])).toThrow(/edge types/);
    const extra = structuredClone(next);
    extra.types.widget = { statuses: [{ name: 'todo', category: 'todo' }] } as never;
    expect(() => assertTaxonomyAddition(current, extra, [])).toThrow(/not the ones asked for/);
    expect(() => assertTaxonomyAddition(current, extra, ['widget'])).not.toThrow();
  });

  it('a recovered addition is read back only when the subject and the committed configuration agree', () => {
    const after = `${DEFAULT_CONFIG_YML}`;
    const last = typeNamesIn(after).at(-1)!;
    expect(committedTypeAddition(`config: add type ${last}`, after)).toEqual([last]);
    expect(committedTypeAddition('config: add type feature', after)).toBeNull();
    expect(committedTypeAddition(`config: add types ${last}`, after)).toBeNull();
    expect(committedTypeAddition(`layout: ${last}`, after)).toBeNull();
  });

  it('the local addTypes and adoptSeedTypes keep their own contract', async () => {
    const local = await store.addTypes(['plan']);
    expect(local.added.map((a) => a.name)).toEqual(['plan']);
    expect(local.commit).toMatch(/^[0-9a-f]{40,64}$/);
    expect(parseOperationMarker(await data('log', '-1', '--format=%B'))).toBeNull();
  });
});

describe('server graph-owned layout', () => {
  const LAYOUT = { nodes: { a: { x: 1, y: 2 } } };

  it('writes one canvas against its version, exactly as the local store writes it', async () => {
    expect(await store.layoutVersion('root')).toBe(ABSENT_OBJECT_VERSION);
    const head = await data('rev-parse', 'HEAD');
    const result = committed(await store.serverWriteLayout('root', LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout')));
    const bytes = `${JSON.stringify(LAYOUT, null, 2)}\n`;
    expect(result).toEqual({ canvasId: 'root', version: layoutVersionOf(bytes) });
    expect(await readFile(join(store.dataDir, 'layout', 'root.json'), 'utf8')).toBe(bytes);
    expect(await store.readLayout('root')).toEqual(LAYOUT);
    expect(await store.layoutVersion('root')).toBe(result.version as string);
    expect(await data('show', '--name-only', '--format=%s', 'HEAD')).toBe('layout: root\n\nlayout/root.json');
    expect(parseOperationMarker(await data('log', '-1', '--format=%B'))).toMatchObject({ operation: 'writeLayout', parentRevision: head, affectedIds: [] });
  });

  it('a stale version conflicts, the same document is a no-op, and other canvases are independent', async () => {
    const first = committed(await store.serverWriteLayout('root', LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout'))) as { version: string };
    const count = await commitCount();
    expect(refusedWith(await store.serverWriteLayout('root', { nodes: {} }, ABSENT_OBJECT_VERSION, op('writeLayout')))).toBe('ORK_OBJECT_CONFLICT');
    // Same value, different key order: compared as JSON, not as bytes.
    expect(await store.serverWriteLayout('root', { nodes: { a: { y: 2, x: 1 } } }, first.version, op('writeLayout'))).toMatchObject({ outcome: 'noop', changed: false });
    expect(await commitCount()).toBe(count);
    committed(await store.serverWriteLayout('other', { nodes: {} }, ABSENT_OBJECT_VERSION, op('writeLayout')));
    expect(await store.layoutVersion('root')).toBe(first.version);
  });

  it('refuses a non-object value, a bad or aliasing canvas ID, and anything that is not a regular file', async () => {
    for (const value of [null, [], 'x', 1, true]) {
      expect(isLayoutDocument(value)).toBe(false);
      expect(refusedWith(await store.serverWriteLayout('root', value, ABSENT_OBJECT_VERSION, op('writeLayout')))).toBe('ORK_VALIDATION');
    }
    for (const id of ['../config', '.hidden', 'a/b', '']) {
      expect(refusedWith(await store.serverWriteLayout(id, LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout'))), id).toBe('ORK_VALIDATION');
    }
    committed(await store.serverWriteLayout('main', LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout')));
    expect(refusedWith(await store.serverWriteLayout('MAIN', { nodes: {} }, ABSENT_OBJECT_VERSION, op('writeLayout')))).toBe('ORK_VALIDATION');
    // Naming main's own version — what a case-insensitive filesystem reads through MAIN.json — is no conflict either:
    // the alias is refused before any version is read, and so is its lane observation.
    const mainVersion = await store.layoutVersion('main');
    expect(refusedWith(await store.serverWriteLayout('MAIN', { nodes: {} }, mainVersion, op('writeLayout')))).toBe('ORK_VALIDATION');
    await expect(store.layoutVersion('MAIN')).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    expect(await store.readLayout('main')).toEqual(LAYOUT);
    // A committed symlink in the canvas's place is not followed.
    const outside = join(repo, 'outside.json');
    await writeFile(outside, '{"keep":true}\n');
    await symlink(outside, join(store.dataDir, 'layout', 'linked.json'));
    await data('add', '-A');
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'hand: link');
    expect(refusedWith(await store.serverWriteLayout('linked', LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout')))).toBe('ORK_VALIDATION');
    await expect(store.layoutVersion('linked')).rejects.toThrow(/not a regular graph artifact/);
    expect(await readFile(outside, 'utf8')).toBe('{"keep":true}\n');
    expect(await data('status', '--porcelain')).toBe('');
  });

  // Only where the filesystem folds case (macOS's default APFS, say): there MAIN.json opens main.json itself.
  it.runIf(CASE_INSENSITIVE)('on a case-insensitive filesystem an alias is invalid, never a conflict, and main is untouched', async () => {
    committed(await store.serverWriteLayout('main', LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout')));
    const count = await commitCount();
    for (const expectVersion of [ABSENT_OBJECT_VERSION, await store.layoutVersion('main')]) {
      expect(refusedWith(await store.serverWriteLayout('MAIN', { nodes: {} }, expectVersion, op('writeLayout')))).toBe('ORK_VALIDATION');
    }
    await expect(store.layoutVersion('MAIN')).rejects.toMatchObject({ code: 'ORK_VALIDATION' });
    expect(await store.readLayout('main')).toEqual(LAYOUT);
    expect(await commitCount()).toBe(count);
    expect(await data('status', '--porcelain')).toBe('');
  });

  it('a symlinked layout directory is not followed', async () => {
    const outside = join(repo, 'elsewhere');
    await mkdir(outside);
    await rm(join(store.dataDir, 'layout'), { recursive: true, force: true });
    await symlink(outside, join(store.dataDir, 'layout'));
    await data('add', '-A');
    await data('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'hand: link dir');
    expect(refusedWith(await store.serverWriteLayout('root', LAYOUT, ABSENT_OBJECT_VERSION, op('writeLayout')))).toBe('ORK_VALIDATION');
  });

  it('a layout that is not JSON reads as absent, matching readLayout', async () => {
    await mkdir(join(store.dataDir, 'layout'), { recursive: true });
    await handCommit('layout/broken.json', '{not json');
    expect(await store.readLayout('broken')).toBeNull();
    expect(await store.layoutVersion('broken')).toBe(ABSENT_OBJECT_VERSION);
    expect(layoutVersionOf('{not json')).toBe(ABSENT_OBJECT_VERSION);
  });

  it('the local writeLayout keeps its own contract', async () => {
    expect(await store.writeLayout('root', LAYOUT)).toBe(true);
    expect(await store.writeLayout('root', LAYOUT)).toBe(false);
    expect(parseOperationMarker(await data('log', '-1', '--format=%B'))).toBeNull();
  });
});

describe('operation markers for artifact writes', () => {
  it('carry no affected node and still parse', async () => {
    committed(await store.serverWriteLayout('root', { nodes: {} }, ABSENT_OBJECT_VERSION, op('writeLayout')));
    const marker = parseOperationMarker(await data('log', '-1', '--format=%B'));
    expect(marker).not.toBeNull();
    expect(marker!.affectedIds).toEqual([]);
    expect(marker!.reservedIds).toEqual([]);
  });
});
