import { mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Point every suite's Ork home at a throwaway directory, before a single test
 * file is loaded.
 *
 * This is a guard rather than a convenience, and it exists because of a real
 * incident: once the CLI started going through the elected home service
 * (`01M21W82GR`), a suite that spawned `ork` with no `ORK_HOME` no longer
 * quietly opened a store — it *elected a service in the developer's own home*
 * and registered its temporary repositories there. Every suite that needs a
 * home now names one; this makes the ones that forget harmless instead of
 * destructive.
 *
 * `ORK_ATC_EVENTS_SOCKET` goes with it for the same reason: a suite that did
 * not point the atc listener somewhere of its own would connect to the
 * developer's live atc.
 *
 * A suite that wants its own home still sets one — `process.env.ORK_HOME`, or
 * `env` on the child it spawns — and wins, because this only fills in a
 * default. The directory is left behind for the OS to reap: a `setupFiles`
 * module runs once per worker and has nowhere to hang a teardown that would
 * not race the other workers sharing it.
 */
const box = realpathSync(mkdtempSync(join(tmpdir(), 'ork-test-home-')));

process.env.ORK_HOME ??= join(box, 'home');
process.env.ORK_ATC_EVENTS_SOCKET ??= join(box, 'no-atc.sock');
