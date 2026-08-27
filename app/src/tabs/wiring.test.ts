import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Where the tab store is wired in.
 *
 * The rule this pins — the URL mirrors the active tab, and the router does not
 * own that state (decision `01m11eymwk`) — is a property of the code's shape
 * rather than of any one rendering. Driving it would need a router, a daemon
 * and a canvas, and this app's tests render statically: `renderToStaticMarkup`
 * runs no effects, so the mirror could not fire in a mount test even with all
 * three standing. So the claims are made against the source, the same split
 * `reframe.test.ts` and `nodeMenuMounts.test.tsx` already make.
 */

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const STORE = read('./tabs.ts');
const BINDING = read('./useTabs.tsx');
const PAGE = read('../pages/CanvasPage.tsx');
const ROUTES = read('../routes.tsx');

describe('the store is testable without a DOM', () => {
  it('imports no React at all', () => {
    // What a tab is and how it changes is data and pure functions. The React
    // binding is a separate file precisely so this one can be exercised by
    // calling it, which is what `tabs.test.ts` does.
    expect(STORE).not.toMatch(/from 'react'/);
    expect(STORE).not.toMatch(/from '@tanstack\/react-router'/);
  });
});

describe('the page draws the active tab, not the address bar', () => {
  it('reads its three location fields off the tab', () => {
    expect(PAGE).toContain('const focusId = tab.focus;');
    expect(PAGE).toContain('const selectedId = tab.sel;');
    expect(PAGE).toContain("const subtree = tab.mode === 'subtree';");
  });

  it('reads the filter and the camera off the tab too', () => {
    // The ruling's per-tab column, all of it: focus, selection, mode, camera
    // and lock, filter and its edit marker.
    expect(PAGE).toContain('const predicates = tab.filter.predicates;');
    expect(PAGE).toContain('const filterEdit = tab.filter.edits;');
    expect(PAGE).toContain('const camera = useTabCamera();');
  });

  it('never reads the URL’s parts itself — it hands the whole thing to the mirror', () => {
    // One consumer of `url` in the page, and it is the reconciliation. A
    // second reader would be a second answer to "where am I", and the two
    // would disagree for exactly as long as a tab switch takes.
    expect(PAGE).toContain('useUrlMirror(url);');
    expect(PAGE).not.toMatch(/\burl\.(focus|sel|mode)\b/);
  });

  it('does not navigate — it moves the tab and lets the URL follow', () => {
    // `<Link>` still renders real anchors for the home crumb and the
    // breadcrumb, which is a URL move the mirror ADOPTS. What the page must
    // not do is drive the router itself: that would be the router owning the
    // location again, and an inactive tab could not be moved that way.
    expect(PAGE).not.toContain('useNavigate');
    expect(BINDING).toContain('useNavigate');
  });
});

describe('a CLI zoom lands on the active tab', () => {
  // Decision `01m11eymwk`: a zoom frames and selects in the tab on screen,
  // never in a new one and never in an inactive one. It holds by CONSTRUCTION
  // — neither arm of the handler has a way to name a tab — which is a claim
  // about which values are passed, and so a claim about the source.
  const wiring = PAGE.slice(PAGE.indexOf('useZoomEvents({'), PAGE.indexOf('});', PAGE.indexOf('useZoomEvents({')));

  it('raises on the active tab’s camera channel, not one of its own', () => {
    expect(wiring).toContain('raise: camera.raise');
    // And that channel is the tab's — the same `camera` the rail's lock and
    // the canvas read, so a locked reader has locked out the agent too.
    expect(PAGE).toContain('const camera = useTabCamera();');
  });

  it('selects through the same move the rest of the page uses', () => {
    // `go` writes the active tab and lets the URL follow. A second path here
    // would be a selection the mirror never heard about.
    expect(wiring).toContain('select: (id) => go(focusId, id)');
  });

  it('does not move the focus', () => {
    // `focusId` is the active tab's own focus, passed straight back in: an
    // agent may point this canvas at a node, never re-root it.
    expect(wiring).not.toMatch(/select:.*\bfocusSubtree\b/);
    expect(PAGE).toContain('const focusId = tab.focus;');
  });

  it('keeps one framing path — the page hands over a raiser, not an intent', () => {
    // The `menu-zoom` intent is CONSTRUCTED in `zoom.ts` and nowhere else.
    // The page may name it in prose (it does, right above the call); what it
    // must never do is build one, because that is the second framing path the
    // ruling forbids.
    expect(PAGE).not.toMatch(/kind:\s*'menu-zoom'/);
  });
});

describe('the store sits above the outlet', () => {
  it('is provided by the shell, so it survives every navigation', () => {
    // The tab strip belongs under the header (T2), and a store created inside
    // the page would be torn down by the very navigations it exists to
    // outlive.
    expect(ROUTES).toContain('<TabsProvider at={seed}>');
    expect(ROUTES.indexOf('<TabsProvider')).toBeLessThan(ROUTES.indexOf('<Outlet />'));
  });

  it('seeds the first tab from the location the window opened on', () => {
    expect(ROUTES).toContain('locationFromUrl(router.state.location)');
  });

  it('hands the page the address bar’s answer and nothing else', () => {
    expect(ROUTES).toContain(
      '<CanvasPage url={{ focus: nodeId, sel: sel ?? null, mode: mode ?? null }} />',
    );
  });

  it('still says arrangement lives in local stores', () => {
    // The routing rule of record, reworded only where the glossary moved:
    // *workspace* now means the window, so the tab list is "arrangement".
    expect(ROUTES).toContain('Arrangement (panes, tabs) lives in local stores, never here.');
    expect(ROUTES).not.toContain('Workspace arrangement');
  });
});
