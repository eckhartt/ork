/**
 * The canonical body, and the version that names it.
 *
 * A body save lands only if the body it was written against is still the
 * current one (specification `01M21RJYQP`, decision 5). The precondition is a
 * *content* precondition — "the text I read is still the text that is there" —
 * so it needs one agreed representation of that text and one hash over it.
 *
 * **Canonical body text** normalizes CRLF to LF and removes whitespace at the
 * end of the entire body — not at each line ending — and carries no terminal
 * newline. That is not a new normalization: it is exactly what the round trip
 * through `parseNodeFile` and `serializeNodeFile` has always done, named and
 * made addressable. Every side uses it: reads, snapshots, save replies,
 * version calculation, and the editor's comparisons.
 *
 * Metadata is excluded, deliberately. A claim taken, a status moved or a title
 * changed while an editor holds a draft must not conflict that draft — those
 * are different edits to different parts of the node, and only the body's own
 * text can invalidate a body precondition.
 *
 * A content change and a return to identical text share a version. That is the
 * honest consequence of hashing content: this is a precondition, not an
 * edit-history counter, and a save onto text identical to what was read is a
 * save onto the text that was read.
 *
 * ## Why the hash is written out here
 *
 * This module is in the `@ork/core/types` closure, which reaches nothing but
 * its own siblings — no `node:*`, no package (see `browser.ts` and
 * `test/browser.test.ts`). The webview needs canonical text and versions for
 * the same reason the daemon does, and `toSnapshot` is synchronous, so
 * `node:crypto` is unavailable and `crypto.subtle` is the wrong shape. What is
 * left is the algorithm itself, which is fifty lines of FIPS 180-4 and is
 * checked against `node:crypto` over a corpus in `test/body.test.ts`.
 */

/** Every body version this build writes and understands carries this prefix. */
export const BODY_VERSION_PREFIX = 'body-v1:';

/**
 * The one representation of a body's text.
 *
 * `\s+$` without the `m` flag anchors at the end of the whole string, which is
 * the specified rule — trailing whitespace goes from the end of the *body*,
 * never from the end of each line, because two trailing spaces are a markdown
 * line break and eating them would rewrite what the author wrote.
 */
export function canonicalBody(body: string): string {
  return body.replace(/\r\n/g, '\n').replace(/\s+$/, '');
}

/**
 * `body-v1:` plus the lowercase-hex SHA-256 of the canonical body.
 *
 * Takes raw text and canonicalizes it here rather than trusting the caller, so
 * a version can never be computed over a representation nobody else uses.
 */
export function bodyVersion(body: string): string {
  return BODY_VERSION_PREFIX + sha256Hex(canonicalBody(body));
}

/**
 * Do two bodies save to the same bytes?
 *
 * The comparison a client makes when a conflict arrives: text that differs
 * only in line endings or trailing blank lines is not a competing edit, it is
 * the same document spelled twice.
 */
export function sameBody(a: string, b: string): boolean {
  return canonicalBody(a) === canonicalBody(b);
}

/** Is this a version string this build could have written? */
export function isBodyVersion(value: unknown): value is string {
  return typeof value === 'string' && /^body-v1:[0-9a-f]{64}$/.test(value);
}

// ── SHA-256 (FIPS 180-4) ──────────────────────────────────────────────
//
// Straight from the specification, operating on 32-bit words with `Math.imul`
// where the product can exceed 2^31. Nothing here is clever; it is here only
// because the browser closure may not import a hash from anywhere.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/**
 * Lowercase-hex SHA-256 of the UTF-8 encoding of `text`.
 *
 * Exported for the remote contract's structural versions (`object-v1:`), which
 * hash canonical JSON with this same function so the browser and the server
 * compute one digest one way. Not a general-purpose crypto API: it is
 * synchronous, unkeyed and sized for documents, not streams.
 */
export function sha256Hex(text: string): string {
  const message = new TextEncoder().encode(text);
  // One 0x80 byte, then zeros, then the 64-bit big-endian bit length.
  const blocks = Math.ceil((message.length + 9) / 64);
  const padded = new Uint8Array(blocks * 64);
  padded.set(message);
  padded[message.length] = 0x80;
  const bits = message.length * 8;
  const view = new DataView(padded.buffer);
  // Lengths beyond 2^53 bits cannot occur: a body is a JavaScript string.
  view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000));
  view.setUint32(padded.length - 4, bits >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let block = 0; block < blocks; block += 1) {
    const base = block * 64;
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(base + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const a = w[i - 15]!;
      const b = w[i - 2]!;
      const s0 = rotr(a, 7) ^ rotr(a, 18) ^ (a >>> 3);
      const s1 = rotr(b, 17) ^ rotr(b, 19) ^ (b >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = [h[0]!, h[1]!, h[2]!, h[3]!, h[4]!, h[5]!, h[6]!, h[7]!];
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (hh + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  let out = '';
  for (const word of h) out += word.toString(16).padStart(8, '0');
  return out;
}
