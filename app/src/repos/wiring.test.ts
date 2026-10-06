import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Where the switcher is wired in.
 *
 * Three of decision 7's rules are properties of the code's *shape* rather than
 * of any one rendering: the webview is never reloaded on a switch, only the
 * selected repository's canvas is mounted, and the terminal is asked for once
 * and never moved. Driving them would need a chassis, a daemon and a DOM, and
 * this app's renders are static — `renderToStaticMarkup` runs no effects. So
 * the claims are made against the source, the same split `tabs/wiring.test.ts`
 * already makes.
 */

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const CONNECTION = read('../data/connection.tsx');
const MAIN = read('../main.tsx');
const GATE = read('../launch/LaunchGate.tsx');
const SWITCHER = read('./RepoSwitcher.tsx');
const BADGE = read('../data/dockBadge.ts');
const OPEN = read('../launch/open.ts');
const RECENTS = read('../launch/Recents.tsx');
const TERMINAL = read('../canvas/TerminalPane.tsx');

describe('a repository switch never reloads the webview', () => {
  it('opens a target on the live session instead of reconnecting', () => {
    // The chassis's target used to force `handleRef.current?.reconnect()`,
    // which took a fresh session, fresh handles and fresh snapshots — a
    // reload in all but name. It is an Open now (specification `01M21RJYQP`,
    // decision 7: "do not reload the webview on repository switch").
    expect(CONNECTION).toContain('openRepository(target.path)');
    expect(CONNECTION).toMatch(/const apply = \(target: LaunchTarget\) => \{[^}]*setSource/);
    // The one remaining reconnect is the chassis's explicit Reconnect ask,
    // which is a stopped service coming back and not a switch.
    const reconnects = CONNECTION.match(/handleRef\.current\?\.reconnect\(\)/g) ?? [];
    expect(reconnects).toHaveLength(2); // the RECONNECT_EVENT listener, and `reconnect`
  });

  it('subscribes a newly opened repository on the stream that is already up', () => {
    expect(CONNECTION).toContain('handleRef.current?.subscribe(repository.handle)');
  });

  it('asks the chassis for no reload of any kind', () => {
    expect(CONNECTION).not.toContain('reload_root');
    expect(CONNECTION).not.toContain('location.reload');
  });
});

describe('only the selected repository is drawn', () => {
  it('hands out one snapshot: the selected registration’s', () => {
    // Every open repository is subscribed and every snapshot is kept — that is
    // what keeps an unselected repository's attention count current — but the
    // canvas can only be built from `snapshot`, and there is one of those.
    expect(CONNECTION).toContain('snapshot: selectedGraph?.snapshot ?? null');
    expect(CONNECTION).toContain('graphs.get(selected.registration)');
  });

  it('mounts the graph for `running` and for nothing else', () => {
    expect(GATE).toContain("view.surface === 'graph' && children");
  });
});

describe('the switcher outlives the graph', () => {
  it('is drawn above the launch gate, not inside it', () => {
    // A selected repository the service will not serve puts the welcome page
    // up. A switcher inside the graph would disappear at exactly the moment
    // the reader needs it to switch away from the repository that failed.
    const switcher = MAIN.indexOf('<RepoSwitcher />');
    const gate = MAIN.indexOf('<LaunchGate>');
    expect(switcher).toBeGreaterThan(-1);
    expect(gate).toBeGreaterThan(switcher);
  });

  it('sums the dock badge across every open repository, not the selected one', () => {
    expect(BADGE).toContain('dockTotal(repos)');
    expect(BADGE).not.toContain('needsMeCount');
  });
});

describe('one Open verb', () => {
  it('leaves no open-in-a-new-window anywhere', () => {
    // "Its open-in-new-window entries go with the multi-window model"
    // (specification `01M21RJYQP`, decision 7).
    for (const source of [OPEN, RECENTS, SWITCHER, MAIN, CONNECTION]) {
      expect(source).not.toContain('open_repo_in_new_window');
      expect(source).not.toContain('new_window');
    }
  });

  it('opens through the chassis picker, which opens into this window', () => {
    expect(SWITCHER).toContain('chooseRepo(chassisInvoke)');
  });
});

describe('the terminal belongs to the window, not to a repository', () => {
  it('names the selected checkout for the chassis’s own first-shell decision', () => {
    // The chassis decides: the launch checkout, else this, else the user's
    // home (specification `01M21RJYQP`, decision 7). The page only says which
    // repository is selected.
    // On a window on migrated graphs the same ask names the graph on screen
    // and its associated checkout instead (`terminalEndpoint.ts`, which pins
    // both shapes; ticket `01M44WRW8H`).
    expect(TERMINAL).toMatch(/const ask = terminalAsk\(selectedRef\.current, shellRef\.current\);/);
    expect(TERMINAL).toMatch(/invoke<[^>]*>\(ask\.command, ask\.args\)/);
    // And what kind of shell to start, from the stored preference — decided
    // once, at the ask, for the same reason as the selection.
    expect(TERMINAL).toContain('shellRef.current');
  });

  it('reads the selection through a ref, so a switch cannot re-ask', () => {
    // A dependency on the selection would tear the socket down and open it
    // again on every switch — a re-attach, which is exactly what decision 7
    // forbids ("no navigation cd's, restarts or re-attaches it").
    expect(TERMINAL).toContain('selectedRef.current');
    expect(TERMINAL).not.toContain('repo.path]');
  });
});
