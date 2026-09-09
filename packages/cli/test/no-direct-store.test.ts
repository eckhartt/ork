import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * There is no direct-store path left in the production CLI.
 *
 * "Production CLI direct-store fallback is removed. Core direct-store access
 * remains a library/test seam and an internal daemon facility, not an
 * alternative user execution path" (specification `01M21RJYQP`, decision 1),
 * and the ticket asks for a test that proves it rather than a comment that
 * claims it.
 *
 * A source scan, deliberately. The behaviour — that every command reaches a
 * service — is proven by `cli.test.ts`, which now runs every one of them
 * against a real daemon and has no other path to fall back to. What a
 * behavioural test cannot prove is the *absence* of a fallback: a
 * `DirectClient` reachable only when no daemon answers would pass every green
 * suite in this repository, because every green suite has a daemon. So this
 * one reads the source.
 */

const SRC = join(import.meta.dirname, '..', 'src');

/** Every production source file of the CLI package. */
async function sources(): Promise<Array<{ file: string; text: string }>> {
  const names = (await readdir(SRC)).filter((name) => name.endsWith('.ts'));
  return Promise.all(
    names.map(async (name) => ({ file: name, text: await readFile(join(SRC, name), 'utf8') })),
  );
}

/**
 * The one command that still opens a store directly, and why.
 *
 * `ork migrate` converts a data branch this build declines to load as a graph
 * at all — a daemon that could open it would not need the migration — so it
 * goes through `OrkStore.openUnchecked`, which is the migration's own door and
 * the only caller it has. Routing it through the service coordinator belongs
 * to the coordinated cutover (`01M21W88E2`), which is where the graph
 * migration lives; until then this is the exception, and it is named here so
 * that a *second* one cannot appear without this test failing.
 */
const MIGRATION_DOOR = { file: 'cli.ts', symbol: 'OrkStore.openUnchecked' };

describe('no production CLI code opens a store directly', () => {
  it('constructs no DirectClient anywhere', async () => {
    for (const { file, text } of await sources()) {
      expect(text, `${file} names DirectClient`).not.toContain('DirectClient');
    }
  });

  it('calls OrkStore.open and OrkStore.init nowhere', async () => {
    for (const { file, text } of await sources()) {
      expect(text, `${file} calls OrkStore.open`).not.toMatch(/OrkStore\.open\b/);
      expect(text, `${file} calls OrkStore.init`).not.toMatch(/OrkStore\.init\b/);
    }
  });

  it('calls OrkStore.openUnchecked only from the migration, and only once', async () => {
    const found: string[] = [];
    for (const { file, text } of await sources()) {
      const hits = text.match(/OrkStore\.openUnchecked\b/g) ?? [];
      for (const _ of hits) found.push(file);
    }
    expect(found).toEqual([MIGRATION_DOOR.file]);
  });

  it('reaches the graph only through the home service', async () => {
    const open = await readFile(join(SRC, 'open.ts'), 'utf8');
    // The two things a client is: a session on the elected service, and a
    // handle on the repository this invocation means.
    expect(open).toContain('connectHomeService');
    expect(open).toContain('openSession');
    expect(open).toContain('openRepo');
    // And the per-repository socket the chassis's daemon binds is not one of
    // the places the CLI looks: joining it would be a second service able to
    // write one graph with no lock between them. It retires with `01M21W8639`.
    expect(open).not.toContain('socketPathFor');
  });
});
