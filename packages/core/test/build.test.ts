import { describe, expect, it } from 'vitest';
import {
  ORK_BUILD_MISMATCH,
  UNIDENTIFIED_BUILD,
  UNIDENTIFIED_BUILD_IDS,
  asBuildManifest,
  buildMismatchDetails,
  buildMismatchMessage,
  buildRecovery,
  buildsMatch,
  isIdentifiedBuild,
  parseBuildManifest,
} from '../src/build.js';

/**
 * Build identity, the pure half: what counts as a build, when two artifacts
 * belong to one, and what a refusal says.
 *
 * The daemon, the CLI and the webview all reach their verdict through these
 * four functions, so the vocabulary is pinned once here rather than three
 * times at three boundaries.
 */

const MINE = '0b3d8f1e-2c4a-4d6b-9f10-7a5c3e8d2b41';
const THEIRS = '11111111-2222-4333-8444-555555555555';

describe('what counts as a build', () => {
  it.each([...UNIDENTIFIED_BUILD_IDS, '', null, undefined])('refuses %s', (id) => {
    expect(isIdentifiedBuild(id)).toBe(false);
  });

  it('accepts an actual build ID', () => {
    expect(isIdentifiedBuild(MINE)).toBe(true);
  });

  it('names the two literals the specification refuses at a handshake', () => {
    // Spelled out rather than sampled: `dev` was the old environment stamp's
    // fallback and `unknown` is what an artifact with no manifest reports, and
    // the specification refuses both by name (`01M21RJYQP`, decision 4).
    expect([...UNIDENTIFIED_BUILD_IDS]).toEqual(['dev', 'unknown']);
    expect(UNIDENTIFIED_BUILD.id).toBe('unknown');
  });
});

describe('whether two artifacts are one build', () => {
  it('matches a build only against itself', () => {
    expect(buildsMatch(MINE, MINE)).toBe(true);
    expect(buildsMatch(MINE, THEIRS)).toBe(false);
  });

  it('never matches an unidentified artifact, even against an equal one', () => {
    // Two artifacts both calling themselves `dev` are not one build — they are
    // two artifacts that cannot say what they are, which is the exact failure
    // the environment stamp used to produce silently.
    expect(buildsMatch('dev', 'dev')).toBe(false);
    expect(buildsMatch('unknown', 'unknown')).toBe(false);
    expect(buildsMatch(null, null)).toBe(false);
    expect(buildsMatch(MINE, null)).toBe(false);
  });
});

describe('the manifest document', () => {
  it('parses the shape the build script writes', () => {
    const manifest = parseBuildManifest(
      JSON.stringify({
        id: MINE,
        revision: '9ecccf1',
        digest: 'abc123',
        builtAt: '2026-09-09T00:00:00Z',
        label: '9ecccf1@2026-09-09T00:00:00Z',
      }),
    );
    expect(manifest?.id).toBe(MINE);
    expect(manifest?.revision).toBe('9ecccf1');
    expect(manifest?.label).toBe('9ecccf1@2026-09-09T00:00:00Z');
  });

  it('is not a manifest without an id', () => {
    expect(parseBuildManifest('{"revision":"9ecccf1"}')).toBeNull();
    expect(parseBuildManifest('{"id":""}')).toBeNull();
    expect(parseBuildManifest('not json at all')).toBeNull();
    expect(asBuildManifest(null)).toBeNull();
    expect(asBuildManifest(42)).toBeNull();
  });

  it('fills the display fields in rather than refusing a bare identity', () => {
    // A manifest is an identity first. Losing the label costs a reader a
    // pleasant string; refusing the document would cost them the daemon.
    const bare = parseBuildManifest(`{"id":"${MINE}"}`);
    expect(bare?.id).toBe(MINE);
    expect(bare?.revision).toBe('unknown');
    expect(bare?.label).toBe('unknown');
  });
});

describe('the refusal', () => {
  const daemon = { build: THEIRS, script: '/Applications/ork.app/…/daemon/main.mjs', pid: 4242 };
  const client = { build: MINE, script: '/Users/nick/.ork/current/cli/ork.mjs' };

  it('carries both IDs, the installation and the three recovery steps', () => {
    const details = buildMismatchDetails(daemon, client);
    expect(details.code).toBe(ORK_BUILD_MISMATCH);
    expect(details.daemon.build).toBe(THEIRS);
    expect(details.client.build).toBe(MINE);
    expect(details.installation).toBe(daemon.script);
    expect(details.recovery).toEqual([
      'ork daemon stop',
      'wait for the daemon to finish draining',
      `ork daemon start from the installation you mean to run (the daemon now running came from ${daemon.script})`,
    ]);
  });

  it('says stop, drain, then start — in that order, always', () => {
    // The order is the recovery: starting before the old owner has drained is
    // how two daemons end up on one home.
    const steps = buildRecovery(null);
    expect(steps[0]).toContain('stop');
    expect(steps[1]).toContain('drain');
    expect(steps[2]).toContain('start');
  });

  it('names both sides and the fix in the human message', () => {
    const message = buildMismatchMessage(daemon, client);
    expect(message).toContain('different builds');
    expect(message).toContain(THEIRS);
    expect(message).toContain(MINE);
    expect(message).toContain('pid 4242');
    expect(message).toContain(daemon.script);
    expect(message).toContain('ork daemon stop');
  });

  it('says which side is nameless, rather than printing a blank', () => {
    expect(buildMismatchMessage({ build: null, script: null }, client)).toContain(
      'the running daemon names no build',
    );
    expect(buildMismatchMessage(daemon, { build: 'dev', script: '/x' })).toContain(
      'this client names no build',
    );
    expect(buildMismatchMessage({ build: null, script: null }, client)).toContain(
      'unknown (names no build)',
    );
  });
});
