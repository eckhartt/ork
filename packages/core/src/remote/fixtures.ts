/**
 * The published canonicalization vectors (specification `01M44SZ5ZZ`,
 * Implementation Decisions §5: "Publish the resulting digest vectors in
 * RemoteContract and use the same fixtures in server/client contract
 * checks").
 *
 * Each vector pins three things: the input, the exact canonical text, and the
 * version string. The canonical texts were written by hand and the digests
 * computed with `node:crypto`, independently of `canonical.ts` and of the
 * longhand SHA-256 in `body.ts`; `test/remoteContract.test.ts` checks that
 * both implementations reproduce every one. A server or client in any
 * language is compatible with this contract exactly when it reproduces this
 * file.
 *
 * Shipped in the browser-safe entry deliberately: a client's own contract
 * check needs them, and they are a few kilobytes of literals.
 */

import { ABSENT, present, type FieldSlot } from './canonical.js';

export interface BodyVector {
  name: string;
  input: string;
  canonical: string;
  version: string;
}

export interface ObjectVector {
  name: string;
  slot: FieldSlot;
  canonical: string;
  version: string;
}

/** Canonical body: CRLF → LF, end-of-body whitespace trimmed, interior line ends kept. */
export const BODY_VECTORS: readonly BodyVector[] = [
  {
    name: 'crlf-and-trailing-whitespace',
    input: 'First line\r\nSecond line\r\n\r\n \t \r\n',
    canonical: 'First line\nSecond line',
    version: 'body-v1:4e8e15379de9fe002455b64e6151cdfad38d0b9512a05fc32205a0ce86bea308',
  },
  {
    name: 'interior-line-end-spaces-kept',
    input: 'two spaces  \nare a break  \n',
    canonical: 'two spaces  \nare a break',
    version: 'body-v1:d553847314603ec63d36b89e6506fe65877cd91e6682b6d69bfb4f00835cfbe3',
  },
  {
    name: 'empty',
    input: '',
    canonical: '',
    version: 'body-v1:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  {
    name: 'whitespace-only',
    input: '\r\n \n\t',
    canonical: '',
    version: 'body-v1:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  },
  {
    name: 'lone-cr-kept',
    input: 'a\rb\r\n',
    canonical: 'a\rb',
    version: 'body-v1:af9081672dd5ef3247a30c2db5b0dafcc9bcf981a26aefb3c55d210d43fcc14e',
  },
  {
    name: 'unicode',
    input: 'Ünïcode ✓ 🚀\r\n',
    canonical: 'Ünïcode ✓ 🚀',
    version: 'body-v1:5cd820cfab25482953c40868951889ef1e9332045040522c09f73bf9dc2c4053',
  },
  {
    name: 'already-canonical',
    input: 'Already canonical',
    canonical: 'Already canonical',
    version: 'body-v1:33da7b5e02c35667cb67afa50c3b1f6c43bb8110df49a3e9ca0ae7b4316351b2',
  },
];

/**
 * Structural versions. `object-a1-b2` and `object-b2-a1` are the same object
 * inserted in both orders and must share a version; the two array vectors
 * differ only in order and must not.
 */
export const OBJECT_VECTORS: readonly ObjectVector[] = [
  {
    name: 'absent',
    slot: ABSENT,
    canonical: '["absent"]',
    version: 'object-v1:40484e9c59942961cf6765b3c408cddd550d8eea3b5cc8cfd12aa1d88092abec',
  },
  {
    name: 'present-null',
    slot: present(null),
    canonical: '["value",null]',
    version: 'object-v1:4c9ddd90e346ca332128b39ad498a1cbf7a3b58d8a6060f6dba65bd6fbd04a67',
  },
  {
    name: 'object-a1-b2',
    slot: present({ a: 1, b: 2 }),
    canonical: '["value",{"a":1,"b":2}]',
    version: 'object-v1:6520a4b59e025c7801c2aae4550d25dd68ad35a3bf66045d349707334a6c6d03',
  },
  {
    name: 'object-b2-a1',
    slot: present({ b: 2, a: 1 }),
    canonical: '["value",{"a":1,"b":2}]',
    version: 'object-v1:6520a4b59e025c7801c2aae4550d25dd68ad35a3bf66045d349707334a6c6d03',
  },
  {
    name: 'array-order-3-1-2',
    slot: present([3, 1, 2]),
    canonical: '["value",[3,1,2]]',
    version: 'object-v1:ab9e4bb8a4b3a001cd9b8efcaf70bded1b84311c861b74565b29e6b01ecaf854',
  },
  {
    name: 'array-order-2-1-3',
    slot: present([2, 1, 3]),
    canonical: '["value",[2,1,3]]',
    version: 'object-v1:b03c383dae76626e267e30d40c52428851cf47a44722ab4effb264dc43e31a37',
  },
  {
    name: 'wrapper-impersonation',
    slot: present(['absent']),
    canonical: '["value",["absent"]]',
    version: 'object-v1:a2e2e98533e203d70772823555bd82806dbdd0fc7710e0e1cd12e3759052ec6f',
  },
  {
    // UTF-16 code-unit order would put U+1F600 (a surrogate pair, 0xD83D…)
    // before U+FF01; code-point order puts it after.
    name: 'code-point-key-order',
    slot: present({ '😀': 1, '！': 2, a: 3, Z: 4 }),
    canonical: '["value",{"Z":4,"a":3,"！":2,"😀":1}]',
    version: 'object-v1:4cc86e4eb8985b293cfff742cef8a2d660f4b22fdb1d9f785dbc42e64e5ff3df',
  },
  {
    name: 'nested-sort-and-order',
    slot: present({ meta: { b: [{ y: 1, x: 2 }], a: null } }),
    canonical: '["value",{"meta":{"a":null,"b":[{"x":2,"y":1}]}}]',
    version: 'object-v1:91205b772a91ea14e4c06301d8280842929620d85fe3116811da15c633157263',
  },
  {
    name: 'string-escaping',
    slot: present('quote" backslash\\ newline\n tab\t ctrl\u0001 slash/'),
    canonical: '["value","quote\\" backslash\\\\ newline\\n tab\\t ctrl\\u0001 slash/"]',
    version: 'object-v1:26cdcc6e581de3c0cb456c867627752f6e127a97212aaa3eae17cd364e3d26c3',
  },
  {
    name: 'finite-numbers',
    slot: present([0, -0, 1.5, -2, 1e21, 0.1, 123456789012]),
    canonical: '["value",[0,0,1.5,-2,1e+21,0.1,123456789012]]',
    version: 'object-v1:3825865ec5b3d2af0548064f4638d18bcdc71e6c911ce9608ec341b2aa8fe73e',
  },
  {
    name: 'empty-object',
    slot: present({}),
    canonical: '["value",{}]',
    version: 'object-v1:06e8d075cc31683ffa159aa149fc4fe389d83f33cd487afbc490e18f697b2a0a',
  },
  {
    name: 'empty-array',
    slot: present([]),
    canonical: '["value",[]]',
    version: 'object-v1:cb6829bdc6e0639375d20d4c99cfc2fc5557f6aec5671ec62733f5fda4fface9',
  },
  {
    name: 'false',
    slot: present(false),
    canonical: '["value",false]',
    version: 'object-v1:8fcbee6bb3ea96a97eb15e121ea0de10b2f9d984589398b7671195810007d9c5',
  },
  {
    name: 'empty-string',
    slot: present(''),
    canonical: '["value",""]',
    version: 'object-v1:5acb84d8e47cc0b5b439b7cd0eded66fd51fdddb64fc373a85fcbf03ba40f7c2',
  },
];

/**
 * Values with no canonical form. Every implementation must refuse each one
 * rather than coerce it. Built by functions because a cycle or a class
 * instance is not a literal.
 */
export const UNSUPPORTED_VALUES: ReadonlyArray<{ name: string; make: () => unknown }> = [
  { name: 'NaN', make: () => Number.NaN },
  { name: 'Infinity', make: () => Number.POSITIVE_INFINITY },
  { name: '-Infinity', make: () => Number.NEGATIVE_INFINITY },
  { name: 'undefined', make: () => undefined },
  { name: 'undefined-property', make: () => ({ a: undefined }) },
  { name: 'undefined-element', make: () => [1, undefined] },
  { name: 'sparse-array', make: () => [1, , 3] }, // eslint-disable-line no-sparse-arrays
  { name: 'function', make: () => () => 1 },
  { name: 'symbol', make: () => Symbol('s') },
  { name: 'bigint', make: () => BigInt(1) },
  { name: 'date', make: () => new Date(0) },
  { name: 'map', make: () => new Map() },
  { name: 'class-instance', make: () => new (class Thing {})() },
  { name: 'symbol-key', make: () => ({ [Symbol('k')]: 1 }) },
  {
    name: 'cycle',
    make: () => {
      const a: Record<string, unknown> = {};
      a.self = a;
      return a;
    },
  },
];
