import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error - a plain .mjs script with no declarations (see scripts/build-manifest.mjs).
import { MANIFEST_FILE, ensureManifest } from '../../../scripts/build-manifest.mjs';

/**
 * The development manifest is one build per *source state*, not one per
 * checkout: while the tree is unchanged, every artifact run out of it shares
 * one ID; once the tree changes, that is a new build with a new ID, and the
 * artifact from before the edit is a different build until it is rebuilt.
 * That second half is what turns "a contract change needs a coordinated
 * rebuild" from a sentence in the README into a refusal at the handshake.
 */

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function checkout(): string {
  const root = mkdtempSync(join(tmpdir(), 'ork-manifest-'));
  scratch.push(root);
  execFileSync('git', ['init', '--quiet', root]);
  mkdirSync(join(root, 'packages', 'core', 'src'), { recursive: true });
  writeFileSync(join(root, 'packages', 'core', 'src', 'protocol.ts'), 'export const v = 1;\n');
  execFileSync('git', ['-C', root, 'add', '-A']);
  return root;
}

describe('ensureManifest', () => {
  it('mints a manifest where there is none, and keeps it while the source stands', () => {
    const root = checkout();
    const first = ensureManifest(root);
    expect(first.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(JSON.parse(readFileSync(join(root, MANIFEST_FILE), 'utf8')).id).toBe(first.id);
    expect(ensureManifest(root).id).toBe(first.id);
  });

  it('mints a new build when the source it described has changed', () => {
    const root = checkout();
    const before = ensureManifest(root);
    writeFileSync(join(root, 'packages', 'core', 'src', 'protocol.ts'), 'export const v = 2;\n');
    const after = ensureManifest(root);
    expect(after.id).not.toBe(before.id);
    expect(after.digest).not.toBe(before.digest);
    expect(JSON.parse(readFileSync(join(root, MANIFEST_FILE), 'utf8')).id).toBe(after.id);
    // And the new one stands in its turn.
    expect(ensureManifest(root).id).toBe(after.id);
  });
});
