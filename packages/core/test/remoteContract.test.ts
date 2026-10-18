import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bodyVersion, canonicalBody } from '../src/body.js';
import { DirectClient } from '../src/client.js';
import { git } from '../src/git.js';
import { isUlid, newUlid } from '../src/ids.js';
import {
  OPERATION_ID_RE as MARKER_OPERATION_ID_RE,
  REVISION_RE as MARKER_REVISION_RE,
  assertOperationIdentity,
  formatOperationMarker,
  parseOperationMarker,
} from '../src/operationMarker.js';
import {
  ABSENT,
  ABSENT_OBJECT_VERSION,
  BODY_VECTORS,
  CAPABILITIES_ROUTE,
  CONTRACT_VERSION,
  ContractError,
  DEFAULT_LIMITS,
  ERROR_CODES,
  FEATURES,
  GRAPHS_ROUTE,
  MARKER_TOKEN_RE,
  NODE_ID_RE,
  OBJECT_VECTORS,
  OPERATIONS,
  OPERATION_ID_RE,
  OPERATION_NAMES,
  OPERATION_NAME_RE,
  QUERY_FIELDS_BY_OPERATION,
  REVISION_RE,
  UNSUPPORTED_IN_V1,
  UNSUPPORTED_VALUES,
  archivedVersion,
  assertCapabilities,
  buildCapabilities,
  canonicalJson,
  claimVersion,
  compareCodePoints,
  edgeMembershipVersion,
  encodeSlot,
  failureEnvelope,
  frontmatterVersion,
  httpBinding,
  httpStatusOf,
  mcpToolFields,
  mcpToolName,
  metaKeyVersion,
  negotiate,
  nodeVersions,
  objectVersion,
  operationForTool,
  operationRoute,
  parseCapabilities,
  parseEnvelope,
  parseGraphSummary,
  parseReceipt,
  present,
  receiptRoute,
  requestDigest,
  requireCapabilities,
  slotOf,
  statusTypeVersion,
  successEnvelope,
  titleVersion,
  validateArgs,
  type OperationName,
  type OperationSpec,
} from '../src/remote.js';
import { OrkStore } from '../src/store.js';
import type { NodeFrontmatter } from '../src/types.js';

/**
 * RemoteContract (`@ork/core/remote`): the published canonicalization
 * vectors, the operation catalogue and its arguments, envelopes, receipts,
 * errors, capabilities and negotiation (specification `01M44SZ5ZZ`,
 * Implementation Decisions §4 and §5).
 *
 * "Client" below is the browser-safe contract code — the longhand SHA-256 in
 * `body.ts` over `canonical.ts`. "Server" is what a Node service computes:
 * `node:crypto` over the same canonical text, and the real store's own body
 * versions on a disposable Git graph. The vectors are the shared fixture
 * both sides are checked against.
 */

const nodeSha = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

const refusal = (run: () => unknown): ContractError => {
  try {
    run();
  } catch (err) {
    return err as ContractError;
  }
  throw new Error('expected a refusal');
};

/** A graph ID: server-minted, a ULID like a node ID — and a different one. */
const GRAPH = '01K7G000000000000000000000';
const NODE = '01K00000000000000000000001';
const OTHER = '01K00000000000000000000002';
const OP_ID = '3f2b8c1e-9d4a-4b7e-8f1c-2a6d5e9b0c71';
const GEN = 'gen-v1:' + 'a'.repeat(64);
const REV = 'b'.repeat(40);
const OV = 'object-v1:' + 'c'.repeat(64);
const BV = 'body-v1:' + 'd'.repeat(64);
const SERVICE = 'svc_0123456789abcdef';

describe('canonical body vectors — client and server digests agree', () => {
  let repo: string;
  let store: OrkStore;

  beforeAll(async () => {
    repo = await mkdtemp(join(tmpdir(), 'ork-contract-'));
    await git(repo, 'init', '-b', 'main');
    await git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '-m', 'init');
    await OrkStore.init(repo);
    store = await OrkStore.open(repo);
  });

  afterAll(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  for (const vector of BODY_VECTORS) {
    it(`${vector.name}: canonical text and body-v1 version`, () => {
      expect(canonicalBody(vector.input)).toBe(vector.canonical);
      // Client: the longhand hash.
      expect(bodyVersion(vector.input)).toBe(vector.version);
      // Server: node:crypto over the canonical text.
      expect(`body-v1:${nodeSha(vector.canonical)}`).toBe(vector.version);
    });
  }

  it('the real store saves each vector body at exactly the published version', async () => {
    // The server path the contract describes: a node created with the raw
    // input reads back with the canonical body and the vector's version, and a
    // conditional save against that version is accepted.
    for (const vector of BODY_VECTORS) {
      const node = await store.createNode({ type: 'feature', title: vector.name, body: vector.input });
      const snapshot = await new DirectClient(store).snapshot();
      const read = snapshot.nodes.find((n) => n.fm.id === node.fm.id)!;
      expect(read.body).toBe(vector.canonical);
      expect(read.bodyVersion).toBe(vector.version);
      const saved = await store.setBody(node.fm.id, `${vector.input}\r\n\r\n`, vector.version);
      expect(bodyVersion(saved.body)).toBe(vector.version);
    }
  });
});

describe('canonical object vectors — client and server digests agree', () => {
  for (const vector of OBJECT_VECTORS) {
    it(`${vector.name}`, () => {
      expect(canonicalJson(encodeSlot(vector.slot))).toBe(vector.canonical);
      expect(objectVersion(vector.slot)).toBe(vector.version);
      expect(`object-v1:${nodeSha(vector.canonical)}`).toBe(vector.version);
    });
  }

  const v = (name: string) => OBJECT_VECTORS.find((vector) => vector.name === name)!.version;

  it('distinguishes absent from present null, and the wrapper from a user value', () => {
    expect(v('absent')).toBe(ABSENT_OBJECT_VERSION);
    expect(v('absent')).not.toBe(v('present-null'));
    expect(v('wrapper-impersonation')).not.toBe(v('absent'));
  });

  it('sorts object keys regardless of insertion order and preserves array order', () => {
    expect(v('object-a1-b2')).toBe(v('object-b2-a1'));
    expect(v('array-order-3-1-2')).not.toBe(v('array-order-2-1-3'));
  });

  it('sorts keys by code point, not by UTF-16 unit — the U+FF01 / U+1F600 trap', () => {
    const keys = ['😀', '！', 'a', 'Z'];
    // The default sort is the trap: surrogate 0xD83D < 0xFF01.
    expect([...keys].sort()).toEqual(['Z', 'a', '😀', '！']);
    expect([...keys].sort(compareCodePoints)).toEqual(['Z', 'a', '！', '😀']);
    expect(compareCodePoints('\u{10000}', '￿')).toBeGreaterThan(0);
    expect(compareCodePoints('ab', 'a')).toBeGreaterThan(0);
  });

  for (const { name, make } of UNSUPPORTED_VALUES) {
    it(`refuses ${name} rather than coercing it`, () => {
      expect(refusal(() => canonicalJson(make())).code).toBe('ORK_VALIDATION');
      expect(refusal(() => objectVersion(present(make()))).code).toBe('ORK_VALIDATION');
    });
  }

  it('reads absent, present-null and in-memory undefined slots distinctly', () => {
    expect(slotOf({}, 'k')).toEqual(ABSENT);
    expect(slotOf(undefined, 'k')).toEqual(ABSENT);
    expect(slotOf({ k: null }, 'k')).toEqual(present(null));
    expect(slotOf({ k: undefined }, 'k')).toEqual(ABSENT);
    // An inherited property is not the record's own field.
    expect(slotOf({}, 'toString')).toEqual(ABSENT);
  });
});

describe('structural version tokens', () => {
  const fm: NodeFrontmatter = {
    id: NODE,
    type: 'feature',
    title: 'One',
    status: 'todo',
    edges: [{ type: 'blocks', to: OTHER }],
    meta: { a: 1, b: null },
  };

  it('each token moves only with its own slot', () => {
    const retitled = { ...fm, title: 'Two' };
    expect(titleVersion(retitled)).not.toBe(titleVersion(fm));
    expect(statusTypeVersion(retitled)).toBe(statusTypeVersion(fm));
    expect(metaKeyVersion(retitled, 'a')).toBe(metaKeyVersion(fm, 'a'));
    // The complete frontmatter version moves with any field.
    expect(frontmatterVersion(retitled)).not.toBe(frontmatterVersion(fm));
    const otherKey = { ...fm, meta: { ...fm.meta, c: 3 } };
    expect(metaKeyVersion(otherKey, 'a')).toBe(metaKeyVersion(fm, 'a'));
    expect(metaKeyVersion(otherKey, 'c')).not.toBe(metaKeyVersion(fm, 'c'));
  });

  it('absent keys, absent edges and an unarchived node have the absent version', () => {
    expect(metaKeyVersion(fm, 'missing')).toBe(ABSENT_OBJECT_VERSION);
    expect(metaKeyVersion(fm, 'b')).not.toBe(ABSENT_OBJECT_VERSION);
    expect(edgeMembershipVersion(fm, 'relates', OTHER)).toBe(ABSENT_OBJECT_VERSION);
    expect(edgeMembershipVersion(fm, 'blocks', OTHER)).not.toBe(ABSENT_OBJECT_VERSION);
    expect(archivedVersion(fm)).toBe(ABSENT_OBJECT_VERSION);
    expect(archivedVersion({ ...fm, archived: true })).not.toBe(ABSENT_OBJECT_VERSION);
  });

  it('a legacy tokenless claim and a claim with a null token differ', () => {
    const legacy = claimVersion({ ...fm, meta: { claimed: 'x' } });
    const nullToken = claimVersion({ ...fm, meta: { claimed: 'x', claimToken: null } });
    expect(legacy).not.toBe(nullToken);
    expect(claimVersion(fm)).toBe(ABSENT_OBJECT_VERSION);
  });

  it('nodeVersions names every present key and edge, and ignores undefined fields', () => {
    const versions = nodeVersions({ ...fm, parent: undefined });
    expect(Object.keys(versions.meta)).toEqual(['a', 'b']);
    expect(versions.edges).toEqual([
      { type: 'blocks', to: OTHER, version: edgeMembershipVersion(fm, 'blocks', OTHER) },
    ]);
    expect(versions.parent).toBe(ABSENT_OBJECT_VERSION);
    expect(versions.frontmatter).toBe(frontmatterVersion(fm));
  });
});

describe('identifier grammars agree with the reviewed commit seam', () => {
  it('the marker uses the contract patterns themselves, not copies', () => {
    expect(MARKER_OPERATION_ID_RE).toBe(OPERATION_ID_RE);
    expect(MARKER_REVISION_RE).toBe(REVISION_RE);
  });

  it('every catalogue operation name, a contract generation and a request digest fit a marker', () => {
    const digest = requestDigest(GRAPH, 'setBody', {
      expectGeneration: GEN,
      operationId: OP_ID,
      nodeId: NODE,
      body: 'x',
      expectBodyVersion: BV,
    });
    expect(digest).toMatch(MARKER_TOKEN_RE);
    for (const operation of OPERATION_NAMES) {
      expect(operation).toMatch(OPERATION_NAME_RE);
      expect(() =>
        assertOperationIdentity({ operationId: OP_ID, operation, actorId: 'actor', generation: GEN, requestDigest: digest }),
      ).not.toThrow();
    }
    const marker = {
      version: 1,
      operationId: OP_ID,
      operation: 'setBody',
      actorId: 'actor',
      generation: GEN,
      requestDigest: digest,
      auditTime: '2026-10-05T00:00:00Z',
      parentRevision: REV,
      affectedIds: [NODE],
      reservedIds: [],
    };
    expect(parseOperationMarker(`node: body ${NODE}\n\n${formatOperationMarker(marker)}`)).toEqual(marker);
  });

  it('node IDs are one grammar for ids.ts and the contract', () => {
    for (let i = 0; i < 20; i += 1) expect(newUlid()).toMatch(NODE_ID_RE);
    for (const value of [NODE, '81K00000000000000000000001', '01k00000000000000000000001', '01K0000000000000000000000I']) {
      expect(isUlid(value)).toBe(NODE_ID_RE.test(value));
    }
  });
});

/** Minimal valid arguments for every operation, used to probe the rules below. */
const MINIMAL: Record<OperationName, Record<string, unknown>> = {
  capabilities: {},
  listGraphs: {},
  operationStatus: { operationId: OP_ID },
  info: {},
  snapshot: {},
  resolve: { ref: 'abc' },
  body: { nodeId: NODE },
  search: { query: 'x' },
  list: {},
  frontier: {},
  context: { nodeId: NODE },
  backlinks: { nodeId: NODE },
  export: {},
  nodeHistory: { nodeId: NODE },
  activityLog: {},
  readPrompt: { name: 'close.md' },
  readLayout: { canvasId: 'main' },
  readAsset: { assetId: 'logo_1' },
  claimInfo: { nodeId: NODE },
  publicationStatus: {},
  create: { type: 'feature', title: 'T' },
  setBody: { nodeId: NODE, body: 'b', expectBodyVersion: BV },
  setTitle: { nodeId: NODE, title: 'T', expectVersion: OV },
  setStatus: { nodeId: NODE, status: 'active', expectVersion: OV },
  setParent: { nodeId: NODE, parent: null, expectVersion: OV },
  retype: { nodeId: NODE, type: 'bug', expectVersion: OV, expectFrontmatterVersion: OV },
  addEdge: { nodeId: NODE, edgeType: 'blocks', to: OTHER, expectVersion: OV },
  removeEdge: { nodeId: NODE, edgeType: 'blocks', to: OTHER, expectVersion: OV },
  setBindings: { nodeId: NODE, patch: { pr: 3 }, expectVersions: { pr: OV } },
  setMeta: { nodeId: NODE, patch: { k: 'v' }, expectVersions: { k: OV } },
  claim: { nodeId: NODE, owner: 'me' },
  release: { nodeId: NODE, token: 'e'.repeat(64) },
  forceRelease: { nodeId: NODE, expectClaimVersion: OV },
  archive: { nodeId: NODE, expectVersion: OV },
  restore: { nodeId: NODE, expectVersion: OV },
  writeLayout: { canvasId: 'main', layout: { x: 1 }, expectVersion: OV },
  addTypes: { names: ['diagram'], expectConfigVersion: OV },
  adoptSeedTypes: { expectConfigVersion: OV },
  closeout: { parentId: NODE, markdown: '## Done' },
  sync: {},
};

const isWrite = (name: OperationName) => (OPERATIONS[name] as OperationSpec).tier === 'write';
const withWrite = (name: OperationName, args: Record<string, unknown>) =>
  isWrite(name) ? { expectGeneration: GEN, operationId: OP_ID, ...args } : args;

describe('the operation catalogue', () => {
  it('names exactly the specified operations, and nothing that runs anything', () => {
    expect([...OPERATION_NAMES].sort()).toEqual(
      [
        'capabilities', 'listGraphs', 'operationStatus',
        'info', 'snapshot', 'resolve', 'body', 'search', 'list', 'frontier', 'context', 'backlinks',
        'export', 'nodeHistory', 'activityLog', 'readPrompt', 'readLayout', 'readAsset', 'claimInfo', 'publicationStatus',
        'create', 'setBody', 'setTitle', 'setStatus', 'setParent', 'retype', 'addEdge', 'removeEdge',
        'setBindings', 'setMeta', 'claim', 'release', 'forceRelease', 'archive', 'restore',
        'writeLayout', 'addTypes', 'adoptSeedTypes', 'closeout', 'sync',
      ].sort(),
    );
    for (const name of ['tether', 'untether', 'tethers', 'zoom', 'rpc', 'exec', 'pty', 'session.open', 'repo.open']) {
      expect(refusal(() => validateArgs(name, {})).code).toBe('ORK_BAD_REQUEST');
      expect(operationForTool(`ork_${name}`)).toBeNull();
    }
  });

  it('accepts minimal arguments for every operation', () => {
    for (const name of OPERATION_NAMES) {
      expect(() => validateArgs(name, withWrite(name, MINIMAL[name])), name).not.toThrow();
    }
  });

  it('every write requires expectGeneration (428) and an operation ID', () => {
    for (const name of OPERATION_NAMES.filter(isWrite)) {
      const noGeneration = refusal(() => validateArgs(name, { operationId: OP_ID, ...MINIMAL[name] }));
      expect(noGeneration.code, name).toBe('ORK_PRECONDITION_REQUIRED');
      expect(noGeneration.details.field).toBe('expectGeneration');
      const noId = refusal(() => validateArgs(name, { expectGeneration: GEN, ...MINIMAL[name] }));
      expect(noId.code, name).toBe('ORK_VALIDATION');
      expect(noId.details.field).toBe('operationId');
      for (const bad of ['short', 'has space in it 1234', 'x'.repeat(129), 'ünïcode-0123456789']) {
        expect(refusal(() => validateArgs(name, { ...withWrite(name, MINIMAL[name]), operationId: bad })).code).toBe(
          'ORK_VALIDATION',
        );
      }
    }
  });

  it('missing semantic preconditions are 428, not 400', () => {
    const cases: Array<[OperationName, string]> = [
      ['setBody', 'expectBodyVersion'],
      ['setTitle', 'expectVersion'],
      ['retype', 'expectFrontmatterVersion'],
      ['forceRelease', 'expectClaimVersion'],
      ['addTypes', 'expectConfigVersion'],
      ['setMeta', 'expectVersions'],
    ];
    for (const [name, field] of cases) {
      const args = withWrite(name, { ...MINIMAL[name] });
      delete args[field];
      const err = refusal(() => validateArgs(name, args));
      expect(err.code, name).toBe('ORK_PRECONDITION_REQUIRED');
      expect(err.details.field).toBe(field);
    }
  });

  it('refuses unknown keys, and names known fields an operation does not accept', () => {
    expect(refusal(() => validateArgs('info', { bogus: 1 })).code).toBe('ORK_BAD_REQUEST');
    expect(refusal(() => validateArgs('info', { __proto__: 1, ...JSON.parse('{"__proto__":1}') })).code).toBe(
      'ORK_BAD_REQUEST',
    );
    const err = refusal(() => validateArgs('backlinks', { nodeId: NODE, types: ['feature'] }));
    expect(err.code).toBe('ORK_VALIDATION');
    expect(err.message).toContain('not accepted by backlinks');
    expect(refusal(() => validateArgs('info', 'x')).code).toBe('ORK_BAD_REQUEST');
    expect(refusal(() => validateArgs('info', null)).code).toBe('ORK_BAD_REQUEST');
    expect(refusal(() => validateArgs('info', [])).code).toBe('ORK_BAD_REQUEST');
  });

  it('meta and binding patches: every touched key has a version, claim keys refuse, null deletes', () => {
    const base = withWrite('setMeta', {});
    const missing = refusal(() =>
      validateArgs('setMeta', { ...base, nodeId: NODE, patch: { a: 1, b: null }, expectVersions: { a: OV } }),
    );
    expect(missing.code).toBe('ORK_PRECONDITION_REQUIRED');
    expect(missing.details.keys).toEqual(['b']);
    const extra = refusal(() =>
      validateArgs('setMeta', { ...base, nodeId: NODE, patch: { a: 1 }, expectVersions: { a: OV, z: OV } }),
    );
    expect(extra.code).toBe('ORK_VALIDATION');
    for (const key of ['claimed', 'claimToken', '__proto__', 'constructor', 'prototype']) {
      const patch = JSON.parse(`{"${key}":"x"}`);
      const versions = JSON.parse(`{"${key}":"${OV}"}`);
      expect(
        refusal(() => validateArgs('setMeta', { ...base, nodeId: NODE, patch, expectVersions: versions })).code,
        key,
      ).toBe('ORK_VALIDATION');
    }
    expect(
      validateArgs('setMeta', { ...base, nodeId: NODE, patch: { gone: null }, expectVersions: { gone: OV } }).patch,
    ).toEqual({ gone: null });
    expect(
      refusal(() =>
        validateArgs('setBindings', { ...withWrite('setBindings', {}), nodeId: NODE, patch: { url: 'x' }, expectVersions: { url: OV } }),
      ).code,
    ).toBe('ORK_VALIDATION');
    expect(refusal(() => validateArgs('create', { ...withWrite('create', MINIMAL.create), meta: { claimed: 'me' } })).code).toBe(
      'ORK_VALIDATION',
    );
  });

  it('refuses paths, URLs and traversal where an artifact name is expected', () => {
    for (const name of ['../config.yml', 'a/b.md', '..', 'https://x', '']) {
      expect(refusal(() => validateArgs('readPrompt', { name })).code, name).toBe('ORK_VALIDATION');
    }
    // Dotted file names are asset IDs (coordinator ruling for graph reads); traversal, hidden names and separators are not.
    for (const assetId of ['../x', 'a/b', '.', '..', '.hidden', 'a\\b', 'a:b', 'a%2fb', 'a b', 'https://x', '/etc/passwd', 'x'.repeat(129)]) {
      expect(refusal(() => validateArgs('readAsset', { assetId })).code, assetId).toBe('ORK_VALIDATION');
    }
    for (const assetId of ['a.b', 'logo.png', 'archive.tar.gz', 'a..b', 'x'.repeat(128)]) {
      expect(validateArgs('readAsset', { assetId }).assetId, assetId).toBe(assetId);
    }
    expect(refusal(() => validateArgs('readLayout', { canvasId: '../x' })).code).toBe('ORK_VALIDATION');
  });

  it('frontier takes the CLI\'s blocked flag, default false, and nothing else new', () => {
    expect(validateArgs('frontier', {})).toMatchObject({ recursive: false, blocked: false });
    expect(validateArgs('frontier', { rootRef: 'map', blocked: true })).toMatchObject({ rootRef: 'map', blocked: true });
    expect(refusal(() => validateArgs('list', { blocked: true })).code).toBe('ORK_VALIDATION');
  });

  it('history pages default to 50 and stop at 500', () => {
    expect(validateArgs('activityLog', {}).limit).toBe(50);
    expect(validateArgs('nodeHistory', { nodeId: NODE, limit: 500 }).limit).toBe(500);
    expect(refusal(() => validateArgs('activityLog', { limit: 501 })).code).toBe('ORK_VALIDATION');
    expect(refusal(() => validateArgs('activityLog', { limit: 0 })).code).toBe('ORK_VALIDATION');
    expect(refusal(() => validateArgs('activityLog', { limit: 1.5 })).code).toBe('ORK_VALIDATION');
  });

  it('query operations accept exactly their published subsets', () => {
    for (const [operation, fields] of Object.entries(QUERY_FIELDS_BY_OPERATION)) {
      // Beside the shared query fields, an operation's own arguments: a node ID, and frontier's
      // `blocked` mode (`ork frontier --blocked`), which selects the evaluator's complement rather than filtering.
      const own = Object.keys(OPERATIONS[operation as OperationName].args).filter(
        (key) => key !== 'expectGeneration' && key !== 'nodeId' && !(operation === 'frontier' && key === 'blocked'),
      );
      expect(own.sort(), operation).toEqual([...fields].sort());
    }
  });
});

describe('request digests', () => {
  const args = {
    expectGeneration: GEN,
    operationId: OP_ID,
    names: ['diagram', 'research', 'diagram'],
    expectConfigVersion: OV,
  };

  it('normalize sets, duplicates and defaults before hashing, and exclude the operation ID', () => {
    const a = requestDigest(GRAPH, 'addTypes', args);
    const b = requestDigest(GRAPH, 'addTypes', { ...args, names: ['research', 'diagram'], operationId: 'x'.repeat(16) });
    expect(a).toBe(b);
    expect(requestDigest(GRAPH, 'list', { recursive: false })).toBe(requestDigest(GRAPH, 'list', {}));
  });

  it('change with the generation, the graph, the operation and every argument', () => {
    const base = requestDigest(GRAPH, 'addTypes', args);
    expect(requestDigest(GRAPH, 'addTypes', { ...args, expectGeneration: 'other' })).not.toBe(base);
    expect(requestDigest(NODE, 'addTypes', args)).not.toBe(base);
    expect(requestDigest(GRAPH, 'addTypes', { ...args, names: ['diagram'] })).not.toBe(base);
  });

  it('refuse requests that would not validate', () => {
    expect(refusal(() => requestDigest(GRAPH, 'addTypes', { ...args, bogus: 1 })).code).toBe('ORK_BAD_REQUEST');
    expect(refusal(() => requestDigest('not-a-graph', 'addTypes', args)).code).toBe('ORK_VALIDATION');
  });
});

describe('addTypes status declarations', () => {
  const memory = [
    { name: 'active', category: 'active' },
    { name: 'superseded', category: 'done' },
    { name: 'retired', category: 'dropped' },
  ];
  const args = { expectGeneration: GEN, operationId: OP_ID, names: ['memory'], expectConfigVersion: OV };

  it('are optional, keyed by a type being added, and keep their order — the first is the default', () => {
    expect(validateArgs('addTypes', args)).not.toHaveProperty('statuses');
    expect(validateArgs('addTypes', { ...args, statuses: { memory } }).statuses).toEqual({ memory });
    const reversed = requestDigest(GRAPH, 'addTypes', { ...args, statuses: { memory: [...memory].reverse() } });
    expect(reversed).not.toBe(requestDigest(GRAPH, 'addTypes', { ...args, statuses: { memory } }));
    expect(mcpToolFields('addTypes')).toHaveProperty('statuses');
    expect(mcpToolFields('addTypes').statuses!.required).toBeFalsy();
  });

  it('refuse a type not in names, an empty list, a bad name or category, and an unknown key', () => {
    const stray = refusal(() => validateArgs('addTypes', { ...args, statuses: { widget: memory } }));
    expect(stray).toMatchObject({ code: 'ORK_VALIDATION', details: { field: 'statuses', keys: ['widget'] } });
    for (const statuses of [
      {},
      { memory: [] },
      { memory: [{ name: 'Active', category: 'active' }] },
      { memory: [{ name: 'active', category: 'live' }] },
      { memory: [{ name: 'active' }] },
    ]) {
      expect(refusal(() => validateArgs('addTypes', { ...args, statuses })).code, JSON.stringify(statuses)).toBe('ORK_VALIDATION');
    }
    // A key the contract does not know is a bad request, here as everywhere.
    const extra = { memory: [{ name: 'active', category: 'active', colour: 'red' }] };
    expect(refusal(() => validateArgs('addTypes', { ...args, statuses: extra })).code).toBe('ORK_BAD_REQUEST');
  });

  it('are an optional feature a service advertises, so an older one is never sent one', () => {
    expect(FEATURES).toHaveProperty('typeStatuses');
    const older = buildCapabilities({ serviceId: SERVICE, graphFormats: [4], operations: ['addTypes', 'operationStatus'], preconditions: ['object-v1'], receipts: true, snapshotStream: false });
    expect(negotiate(older, { operations: ['addTypes'] })).toMatchObject({ ok: true });
    expect(negotiate(older, { operations: ['addTypes'], features: ['typeStatuses'] })).toMatchObject({ ok: false, error: { code: 'ORK_CAPABILITY_UNSUPPORTED' } });
  });
});

describe('envelopes', () => {
  it('a graph read names service, graph, generation and revision', () => {
    const env = successEnvelope({ serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, result: { x: 1 } });
    expect(env).toEqual({
      contractVersion: CONTRACT_VERSION,
      ok: true,
      serviceId: SERVICE,
      graphId: GRAPH,
      generation: GEN,
      revision: REV,
      result: { x: 1 },
    });
  });

  it('a service read and an early error omit graph fields instead of inventing them', () => {
    expect(successEnvelope({ serviceId: SERVICE, result: [] })).not.toHaveProperty('graphId');
    const early = failureEnvelope({
      serviceId: SERVICE,
      graphId: GRAPH,
      error: { code: 'ORK_UNAUTHENTICATED', message: 'no credential' },
    });
    expect(early).not.toHaveProperty('generation');
    expect(early).not.toHaveProperty('revision');
  });

  it('refuses malformed envelopes', () => {
    const ok = { contractVersion: 1, serviceId: SERVICE, ok: true, result: null };
    expect(() => parseEnvelope(ok)).not.toThrow();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['wrong contract version', { ...ok, contractVersion: 2 }],
      ['ok without result', { contractVersion: 1, serviceId: SERVICE, ok: true }],
      ['ok with error', { ...ok, error: { code: 'ORK_NOT_FOUND', message: 'x' } }],
      ['failure without error', { contractVersion: 1, serviceId: SERVICE, ok: false }],
      ['failure with result', { ...ok, ok: false, error: { code: 'ORK_NOT_FOUND', message: 'x' } }],
      ['revision without generation', { ...ok, graphId: GRAPH, revision: REV }],
      ['generation without graph', { ...ok, generation: GEN }],
      ['bad error code', { contractVersion: 1, serviceId: SERVICE, ok: false, error: { code: 'nope', message: 'x' } }],
      ['non-JSON result', { ...ok, result: Number.NaN }],
    ];
    for (const [why, value] of cases) {
      // Malformed known fields refuse in both modes: tolerance is for additions.
      expect(() => parseEnvelope(value), why).toThrow(ContractError);
      expect(() => parseEnvelope(value, 'strict'), why).toThrow(ContractError);
    }
  });

  it('a client tolerates additive fields from a newer v1 service; a service may not send them', () => {
    const newer = {
      contractVersion: 1,
      serviceId: SERVICE,
      ok: false,
      graphId: GRAPH,
      generation: GEN,
      error: { code: 'ORK_UNAVAILABLE', message: 'held', retryAfterMs: 500 },
      receipt: { operationId: OP_ID, graphId: GRAPH, generation: GEN, state: 'unknown', affectedIds: [], queuedAt: 'x' },
      traceId: 'abc',
    };
    const read = parseEnvelope(newer);
    expect(read).not.toHaveProperty('traceId');
    expect((read as { error: object }).error).toEqual({ code: 'ORK_UNAVAILABLE', message: 'held' });
    expect(read.receipt).toEqual({ operationId: OP_ID, graphId: GRAPH, generation: GEN, state: 'unknown', affectedIds: [] });
    expect(refusal(() => parseEnvelope(newer, 'strict')).code).toBe('ORK_BAD_REQUEST');
    expect(() =>
      successEnvelope({ serviceId: SERVICE, result: 1, ...({ traceId: 'abc' } as object) } as never),
    ).toThrow(ContractError);
    // Tolerance never relaxes the per-state receipt rules.
    expect(() => parseEnvelope({ ...newer, receipt: { ...newer.receipt, revision: REV } })).toThrow(ContractError);
    expect(() => parseReceipt({ ...newer.receipt, queuedAt: 'x' }, 'receipt', 'strict')).toThrow(ContractError);
  });

  it('accepts an unrecognized ORK_ code from a newer server, but builds only known ones', () => {
    const future = { contractVersion: 1, serviceId: SERVICE, ok: false, error: { code: 'ORK_FUTURE_THING', message: 'x' } };
    expect(parseEnvelope(future).ok).toBe(false);
    expect(() => failureEnvelope({ serviceId: SERVICE, error: { code: 'ORK_FUTURE_THING', message: 'x' } })).toThrow();
  });

  it('a receipt must belong to the envelope graph and generation, and success never carries a rejection', () => {
    const receipt = { operationId: OP_ID, graphId: GRAPH, generation: GEN, state: 'committed', changed: true, affectedIds: [NODE], revision: REV };
    const base = { serviceId: SERVICE, graphId: GRAPH, generation: GEN, revision: REV, result: {} };
    expect(successEnvelope({ ...base, receipt: receipt as never }).receipt?.state).toBe('committed');
    expect(() => successEnvelope({ ...base, receipt: { ...receipt, graphId: OTHER } as never })).toThrow();
    expect(() => successEnvelope({ ...base, receipt: { ...receipt, generation: 'g2' } as never })).toThrow();
    expect(() =>
      successEnvelope({ ...base, receipt: { ...receipt, state: 'rejected', changed: false, errorCode: 'ORK_BODY_CONFLICT' } as never }),
    ).toThrow();
    const unknown = { operationId: OP_ID, graphId: GRAPH, generation: GEN, state: 'unknown', affectedIds: [] };
    const held = failureEnvelope({ serviceId: SERVICE, graphId: GRAPH, error: { code: 'ORK_UNAVAILABLE', message: 'held' }, receipt: unknown as never });
    expect(held.receipt?.state).toBe('unknown');
  });
});

describe('receipts', () => {
  const base = { operationId: OP_ID, graphId: GRAPH, generation: GEN, affectedIds: [NODE] };

  it('pending and unknown omit changed and revision', () => {
    for (const state of ['pending', 'unknown']) {
      expect(parseReceipt({ ...base, state })).toEqual({ ...base, state });
      expect(() => parseReceipt({ ...base, state, changed: false })).toThrow(ContractError);
      expect(() => parseReceipt({ ...base, state, revision: REV })).toThrow(ContractError);
    }
    expect(parseReceipt({ ...base, state: 'unknown', errorCode: 'ORK_UNAVAILABLE' }).errorCode).toBe('ORK_UNAVAILABLE');
    expect(() => parseReceipt({ ...base, state: 'pending', errorCode: 'ORK_UNAVAILABLE' })).toThrow(ContractError);
  });

  it('committed carries changed and revision — changed:false is a committed no-op — and no error', () => {
    expect(parseReceipt({ ...base, state: 'committed', changed: false, revision: REV }).changed).toBe(false);
    expect(() => parseReceipt({ ...base, state: 'committed', revision: REV })).toThrow(ContractError);
    expect(() => parseReceipt({ ...base, state: 'committed', changed: true })).toThrow(ContractError);
    expect(() => parseReceipt({ ...base, state: 'committed', changed: true, revision: REV, errorCode: 'ORK_X' })).toThrow();
  });

  it('rejected can never claim a change', () => {
    expect(parseReceipt({ ...base, state: 'rejected', errorCode: 'ORK_BODY_CONFLICT' }).state).toBe('rejected');
    expect(() => parseReceipt({ ...base, state: 'rejected', changed: true })).toThrow(ContractError);
  });

  it('refuses unknown states, fields and malformed identities', () => {
    expect(() => parseReceipt({ ...base, state: 'done' })).toThrow(ContractError);
    expect(() => parseReceipt({ ...base, state: 'pending', extra: 1 }, 'receipt', 'strict')).toThrow(ContractError);
    expect(parseReceipt({ ...base, state: 'pending', extra: 1 })).toEqual({ ...base, state: 'pending' });
    expect(() => parseReceipt({ ...base, state: 'pending', affectedIds: ['nope'] })).toThrow(ContractError);
    expect(() => parseReceipt({ ...base, state: 'pending', operationId: 'short' })).toThrow(ContractError);
  });
});

describe('errors, routes and MCP names', () => {
  it('carries the specified HTTP statuses', () => {
    expect(httpStatusOf('ORK_UNAUTHENTICATED')).toBe(401);
    expect(httpStatusOf('ORK_SCOPE_DENIED')).toBe(403);
    expect(httpStatusOf('ORK_GRAPH_NOT_FOUND')).toBe(404);
    expect(httpStatusOf('ORK_OPERATION_NOT_FOUND')).toBe(404);
    expect(httpStatusOf('ORK_PRECONDITION_REQUIRED')).toBe(428);
    expect(httpStatusOf('ORK_STALE_GENERATION')).toBe(409);
    expect(httpStatusOf('ORK_CAPABILITY_UNSUPPORTED')).toBe(409);
    expect(httpStatusOf('ORK_GRAPH_SUSPENDED')).toBe(423);
    expect(httpStatusOf('ORK_LIMIT')).toBe(413);
    expect(httpStatusOf('ORK_LIMIT', 'admission')).toBe(429);
    expect(httpStatusOf('ORK_RECOVERY_REQUIRED')).toBe(503);
    for (const [code, statuses] of Object.entries(ERROR_CODES)) expect(statuses.length, code).toBeGreaterThan(0);
  });

  it('derives routes from the catalogue: POST to invoke, GET for receipts and service reads', () => {
    expect(operationRoute(GRAPH, 'setBody')).toBe(`/v1/graphs/${GRAPH}/operations/setBody`);
    expect(receiptRoute(GRAPH, OP_ID)).toBe(`/v1/graphs/${GRAPH}/operations/${OP_ID}`);
    expect(httpBinding('capabilities')).toEqual({ method: 'GET', path: CAPABILITIES_ROUTE });
    expect(httpBinding('listGraphs')).toEqual({ method: 'GET', path: GRAPHS_ROUTE });
    expect(httpBinding('operationStatus').method).toBe('GET');
    expect(httpBinding('list')).toEqual({ method: 'POST', path: '/v1/graphs/{graphId}/operations/list' });
    expect(() => operationRoute(GRAPH, 'capabilities')).toThrow();
    expect(() => operationRoute('../x', 'list')).toThrow();
  });

  it('MCP tool names are ork_ plus snake case, and graph tools take graphId', () => {
    expect(mcpToolName('capabilities')).toBe('ork_capabilities');
    expect(mcpToolName('listGraphs')).toBe('ork_list_graphs');
    expect(mcpToolName('operationStatus')).toBe('ork_operation_status');
    expect(mcpToolName('adoptSeedTypes')).toBe('ork_adopt_seed_types');
    for (const name of OPERATION_NAMES) expect(operationForTool(mcpToolName(name))).toBe(name);
    expect(mcpToolFields('setBody').graphId?.required).toBe(true);
    expect(mcpToolFields('operationStatus').graphId?.required).toBe(true);
    expect(mcpToolFields('listGraphs')).not.toHaveProperty('graphId');
  });

  it('discovery summaries carry a reason exactly when unavailable', () => {
    expect(parseGraphSummary({ graphId: GRAPH, displayName: 'ork', availability: 'available' }).availability).toBe('available');
    expect(parseGraphSummary({ graphId: GRAPH, displayName: 'ork', availability: 'unavailable', reason: 'suspended' }).reason).toBe('suspended');
    expect(() => parseGraphSummary({ graphId: GRAPH, displayName: 'ork', availability: 'unavailable' })).toThrow();
    expect(() => parseGraphSummary({ graphId: GRAPH, displayName: 'ork', availability: 'available', reason: 'x' })).toThrow();
  });
});

describe('capabilities and negotiation', () => {
  const reads = buildCapabilities({
    serviceId: SERVICE,
    graphFormats: [4],
    operations: ['capabilities', 'listGraphs', 'snapshot', 'list'],
    receipts: false,
    snapshotStream: false,
    build: 'server-build-1',
  });

  it('a capabilities document lists only what it was built with — there is no default list', () => {
    expect(reads.operations).toEqual(['capabilities', 'list', 'listGraphs', 'snapshot']);
    expect(reads.features).toEqual([]);
    expect(reads.limits).toEqual(DEFAULT_LIMITS);
    const none = buildCapabilities({ serviceId: SERVICE, graphFormats: [4], operations: [], receipts: false, snapshotStream: false });
    expect(none.operations).toEqual([]);
  });

  it('a service may not advertise operations the contract lacks, unknown features or v1-unsupported observation', () => {
    const doc = { ...reads };
    expect(() => assertCapabilities({ ...doc, operations: ['zoom'] })).toThrow(ContractError);
    expect(() => assertCapabilities({ ...doc, features: ['fancy'] })).toThrow(ContractError);
    expect(() => assertCapabilities({ ...doc, preconditions: ['object-v2'] })).toThrow(ContractError);
    expect(refusal(() => assertCapabilities({ ...doc, eventsReplay: true })).code).toBe('ORK_BAD_REQUEST');
    for (const name of UNSUPPORTED_IN_V1) {
      expect(() => assertCapabilities({ ...doc, features: [name] }), name).toThrow(ContractError);
      expect(() => assertCapabilities({ ...doc, operations: [name] }), name).toThrow(ContractError);
    }
    expect(Object.keys(FEATURES).some((name) => UNSUPPORTED_IN_V1.includes(name))).toBe(false);
  });

  it('a service may not advertise writes without receipts and receipt lookup', () => {
    expect(() => assertCapabilities({ ...reads, operations: ['setBody'], receipts: false })).toThrow(/receipts/);
    expect(() => assertCapabilities({ ...reads, operations: ['setBody'], receipts: true })).toThrow(/operationStatus/);
    expect(() =>
      assertCapabilities({ ...reads, operations: ['setBody', 'operationStatus'], receipts: true, preconditions: ['body-v1'] }),
    ).not.toThrow();
  });

  describe('newer service, older client', () => {
    // What a later v1 service might send: an optional feature, an operation,
    // a precondition family, a limit and a top-level key this build has never
    // heard of — plus a name v1 rules out.
    const newer = {
      serviceId: SERVICE,
      contractVersions: [1, 2],
      graphFormats: [4, 5],
      operations: ['capabilities', 'list', 'snapshot', 'setBody', 'operationStatus', 'futureOp', 'tether'],
      preconditions: ['body-v1', 'object-v1', 'object-v2'],
      receipts: true,
      snapshotStream: true,
      features: ['publicationStatus', 'someFutureFeature', 'presence'],
      limits: { ...DEFAULT_LIMITS, futureLimit: 3 },
      build: 'server-build-9',
      eventsReplay: { since: 'never' },
    };

    it('parses, keeping what it knows and setting the rest aside', () => {
      const caps = parseCapabilities(newer);
      expect(caps.operations).toEqual(['capabilities', 'list', 'operationStatus', 'setBody', 'snapshot']);
      expect(caps.features).toEqual(['publicationStatus']);
      expect(caps.preconditions).toEqual(['body-v1', 'object-v1']);
      expect(caps.limits).toEqual(DEFAULT_LIMITS);
      expect(caps.unrecognized).toEqual({
        operations: ['futureOp', 'tether'],
        features: ['presence', 'someFutureFeature'],
        keys: ['eventsReplay'],
      });
      expect(caps).not.toHaveProperty('eventsReplay');
    });

    it('negotiates exactly what the client requires and nothing it set aside', () => {
      const caps = parseCapabilities(newer);
      expect(negotiate(caps, { operations: ['list', 'setBody'], features: ['publicationStatus'], snapshotStream: true })).toEqual({
        ok: true,
        contractVersion: 1,
      });
      const futureOp = negotiate(caps, { operations: ['futureOp' as OperationName] });
      expect(futureOp).toMatchObject({ ok: false, error: { details: { missing: { operations: ['futureOp'] } } } });
      const tether = negotiate(caps, { operations: ['tether' as OperationName], features: ['presence' as never] });
      expect(tether).toMatchObject({
        ok: false,
        error: { code: 'ORK_CAPABILITY_UNSUPPORTED', details: { missing: { operations: ['tether'], features: ['presence'] } } },
      });
    });

    it('still refuses malformed known fields', () => {
      const bad: Array<[string, Record<string, unknown>]> = [
        ['service ID', { ...newer, serviceId: 'x' }],
        ['operations type', { ...newer, operations: 'list' }],
        ['operation member type', { ...newer, operations: [1] }],
        ['receipts type', { ...newer, receipts: 'yes' }],
        ['contract version type', { ...newer, contractVersions: ['1'] }],
        ['empty contract versions', { ...newer, contractVersions: [] }],
        ['negative limit', { ...newer, limits: { ...newer.limits, requestBytes: -1 } }],
        ['missing limit', { ...newer, limits: { requestBytes: 1 } }],
        ['page default over max', { ...newer, limits: { ...DEFAULT_LIMITS, historyPageDefault: 600 } }],
        ['missing field', { ...newer, snapshotStream: undefined }],
        ['not an object', [] as unknown as Record<string, unknown>],
      ];
      for (const [why, doc] of bad) expect(() => parseCapabilities(doc), why).toThrow(ContractError);
    });

    it('a write advertised without receipts parses, but cannot be negotiated', () => {
      const caps = parseCapabilities({ ...newer, operations: ['setBody'], receipts: false });
      expect(negotiate(caps, { operations: ['setBody'] })).toMatchObject({
        ok: false,
        error: { details: { missing: { receipts: true, operations: ['operationStatus'] } } },
      });
    });
  });

  it('negotiates by contract version and features, never by build ID', () => {
    // The client is a different build; nothing compares the two.
    expect(negotiate(reads, { operations: ['list'] })).toEqual({ ok: true, contractVersion: 1 });
    expect(negotiate({ ...reads, build: 'something-else' }, { operations: ['list'] }).ok).toBe(true);
    expect(negotiate({ ...reads, build: undefined }, {}).ok).toBe(true);
  });

  it('refuses before sending what the service does not serve', () => {
    const missingOp = negotiate(reads, { operations: ['search', 'list'] });
    expect(missingOp).toMatchObject({
      ok: false,
      error: { code: 'ORK_CAPABILITY_UNSUPPORTED', details: { serviceId: SERVICE, missing: { operations: ['search'] } } },
    });
    const version = negotiate(reads, { contractVersions: [2] });
    expect(version).toMatchObject({ ok: false, error: { details: { missing: { contractVersions: [2] } } } });
    const stream = negotiate(reads, { snapshotStream: true, features: ['publicationStatus'], graphFormats: [5] });
    expect(stream).toMatchObject({
      ok: false,
      error: { details: { missing: { snapshotStream: true, features: ['publicationStatus'], graphFormats: [5] } } },
    });
  });

  it('a write implies receipts and its precondition family', () => {
    const half = { ...reads, operations: [...reads.operations, 'setBody' as const] };
    const outcome = negotiate(half, { operations: ['setBody'] });
    expect(outcome).toMatchObject({ ok: false, error: { details: { missing: { preconditions: ['body-v1'], receipts: true } } } });
    expect(() => requireCapabilities(half, { operations: ['setBody'] })).toThrow(ContractError);
    const full = buildCapabilities({
      serviceId: SERVICE,
      graphFormats: [4],
      operations: ['setBody', 'operationStatus'],
      preconditions: ['body-v1'],
      receipts: true,
      snapshotStream: false,
    });
    expect(requireCapabilities(full, { operations: ['setBody'] })).toBe(1);
  });
});
