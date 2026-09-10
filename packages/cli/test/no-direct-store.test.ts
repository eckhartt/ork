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
    // And there is no second endpoint to look at. The per-repository socket a
    // chassis-spawned daemon used to bind is gone from the whole build — the
    // daemon that bound it is gone — so this asserts the symbol has no
    // definition left anywhere rather than merely that this file avoids it.
    expect(open).not.toContain('socketPathFor');
    const protocol = await readFile(
      join(SRC, '..', '..', 'core', 'src', 'protocol.ts'),
      'utf8',
    );
    expect(
      protocol,
      'socketPathFor derives the per-repository socket path; nothing binds or connects to one',
    ).not.toContain('socketPathFor');
  });

  it('leaves the chassis no socket client of its own', async () => {
    // "The native chassis never opens daemon.sock itself: it obtains the UI
    // credentials … by spawning the packaged CLI on Bun in a credentials mode"
    // (specification `01M21RJYQP`, decision 2). The credentials come from this
    // CLI, in this mode, and the proof that the chassis has no socket client is
    // in `app/src-tauri`: no `UnixStream`, and no `daemon.sock`.
    const chassis = join(SRC, '..', '..', '..', 'app', 'src-tauri', 'src');
    const rust = (await readdir(chassis, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.rs'))
      .map((entry) => join(entry.parentPath, entry.name));
    expect(rust.length, 'the chassis sources were not found').toBeGreaterThan(5);
    for (const file of rust) {
      // Comments stripped first: these files *say* why the chassis has no
      // socket client, and a scan that read prose as code could never pass.
      const text = (await readFile(file, 'utf8'))
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n');
      // Nothing in the chassis speaks a unix socket at all — not the app, not
      // the native host. The host's own verdict is a lock probe, a file read
      // and a kill(pid, 0), which is why it works with the socket broken.
      expect(text, `${file} opens a unix socket`).not.toMatch(
        /os::unix::net|UnixStream|UnixDatagram/,
      );
    }
    // And the app binary never so much as derives the socket's path: the name
    // belongs to the host module, which only asks whether the file exists.
    const app = await readFile(join(chassis, 'main.rs'), 'utf8');
    expect(app, 'the chassis derives the daemon socket path').not.toMatch(
      /home_socket\(|DAEMON_SOCKET/,
    );
    // And the credentials mode is a real command of this CLI, which is what
    // the chassis runs instead — named in the chassis, and answered here.
    const cli = await readFile(join(SRC, 'cli.ts'), 'utf8');
    expect(cli).toContain("command('ui-credentials')");
    expect(cli).toContain('uiCredentials()');
    expect(app, 'the chassis names the credentials mode it runs').toContain('ui-credentials');
    expect(app, 'and the entry it runs it from').toContain('cli/ork.mjs');
  });

  it('leaves the chassis no way to end the service', async () => {
    // "Closing the window leaves the service and agents running" and "a CLI
    // sync in flight completes" (specification `01M21RJYQP`, decision 7). The
    // chassis used to hold its daemon's stdin and SIGTERM it on the way out;
    // what makes the new rule checkable rather than hoped for is that no signal
    // is sent from the app binary at all, and there is no child of it to send
    // one to.
    //
    // The host is exempt and is the only exemption: `force-stop` is a named
    // operator action, reachable from `ork daemon force-stop` and from nowhere
    // in the window.
    const chassis = join(SRC, '..', '..', '..', 'app', 'src-tauri', 'src');
    const app = (await readdir(chassis, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile() && entry.name.endsWith('.rs'))
      .map((entry) => join(entry.parentPath, entry.name))
      // The native host is the exemption, in both of its halves: the bin and
      // the module it shares with the app's own tests.
      .filter((file) => !file.includes('service_host') && !file.includes('ork-service-host'));
    expect(app.length, 'the chassis sources were not found').toBeGreaterThan(4);
    for (const file of app) {
      const text = (await readFile(file, 'utf8'))
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('//'))
        .join('\n');
      // The terminal owns a PTY of its own and reaps it; nothing else in the
      // chassis signals anything.
      if (file.includes('terminal')) continue;
      expect(text, `${file} signals a process`).not.toMatch(/SIGTERM|SIGKILL|libc::kill/);
    }
  });
});
