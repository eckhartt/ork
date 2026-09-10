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
const PERSIST = read('./persist.ts');
const MENU_HOST = read('../canvas/useNodeMenu.ts');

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
  // Decision `01m11eymwk`: a plain zoom frames and selects in the tab on
  // screen, never in an inactive one — and, until `01m12qxf1r` §6 granted
  // `--new-tab` its exception, never in a new one either. What is pinned here
  // is the arm the amendment did not touch: it holds by CONSTRUCTION, because
  // the raiser and the move it is handed name no tab at all. The spawned arm
  // is pinned further down, where the spawn path is.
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

describe('an atc follow reaches the raise-or-spawn transition, and nothing else', () => {
  // Spec `01m1ed8t8t`, section "Follow". Like the zoom above, a claim about
  // which values reach what, made against the source: driving it would need a
  // daemon, atc and a router. The transition itself is pure and lives in
  // `tabs.ts` (`followStep`), tested in `tabs.test.ts`; the listener's rules
  // and ordering are driven in `canvas/follow.test.ts`. What is pinned here
  // is that the page hands the event to exactly that machinery.
  const wiring = PAGE.slice(
    PAGE.indexOf('useFollowEvents({'),
    PAGE.indexOf('});', PAGE.indexOf('useFollowEvents({')),
  );

  it('decides with the store’s own pure transition, over the LIVE tab state', () => {
    expect(wiring).toContain('step: (anchor) => followStep(store.getState(), anchor)');
    expect(STORE).toContain('export function followStep(');
  });

  it('raises an existing tab through `setActive` — no camera event on that arm', () => {
    // The whole no-steal rule: `setActive` is not a camera transition, so a
    // raised tab keeps its viewport exactly where the reader left it.
    expect(wiring).toContain('activate: store.setActive');
  });

  it('spawns through the SAME handler `--new-tab` uses — one spawn path, a fourth caller', () => {
    expect(wiring).toContain('openTab: openNeighbourhoodTab');
    expect(wiring).not.toMatch(/store\.openTab\(/);
  });

  it('gates on the follow toggle, read at delivery', () => {
    expect(wiring).toContain('enabled: () => followEnabled');
  });

  it('never consults the camera lock', () => {
    // The one control that stops atc moving the view is the follow toggle;
    // the lock covers camera intents, and a raise carries none.
    expect(wiring).not.toMatch(/\block(ed)?\b/i);
  });

  it('persists the toggle per repo, in its own key OUTSIDE the tab store', () => {
    expect(PAGE).toContain('readFollowEnabled(globalThis.sessionStorage, currentRepo())');
    expect(PAGE).toContain('writeFollowEnabled(globalThis.sessionStorage, currentRepo(), on)');
    // Not a field of the persisted tab list: the tab store's versioning must
    // not eat it, and a tab is not where a window-wide control lives.
    expect(PERSIST).not.toMatch(/followEnabled|FOLLOW_KEY|'follow'/);
  });

  it('builds no camera intent of its own — the frame comes composed from `canvas/zoom.ts`', () => {
    // Same rule as the zoom wiring: `menu-zoom` is constructed in the canvas
    // modules (`frameNode`), and a page that built one would be the second
    // framing path the ruling forbids. The listener raises it AFTER the spawn
    // — the ordering is asserted where the listener is driven.
    const FOLLOW = read('../canvas/follow.ts');
    expect(FOLLOW).toContain('openTab(neighbourhoodTab(event.id));');
    expect(FOLLOW).toContain('raise(frameNode(event.id));');
    expect(FOLLOW.indexOf('openTab(neighbourhoodTab(event.id));')).toBeLessThan(
      FOLLOW.indexOf('raise(frameNode(event.id));'),
    );
  });
});

describe('the node menu opens a tab through the store, and only through it', () => {
  // Ticket `01m11gjj39`. Like the zoom above, what matters is which values are
  // passed to what — a claim about the source, because the alternative needs a
  // canvas, a daemon and a router to say something weaker.

  it('spawns with the store’s own transition, not a tab the page built', () => {
    expect(PAGE).toContain('store.openTab({ focus: id, sel: id })');
    // The page has no business assembling a `Tab`: the filter, the lock and
    // the frame a spawned tab is born with are all decided in `tabs.ts`, and a
    // second assembler is a second set of answers to them.
    expect(PAGE).not.toMatch(/\bnewTab\(/);
  });

  it('selects the node it opens on, and does not re-root the new tab', () => {
    // `sel` so the panel agrees with what the tab is looking at — the same
    // pairing `ork zoom` makes. No `mode`, because opening a tab on a node is
    // not the strong drill-in that makes it the whole canvas.
    const opener = PAGE.slice(PAGE.indexOf('const openInNewTab'), PAGE.indexOf('[store],'));
    expect(opener).toContain('{ focus: id, sel: id }');
    expect(opener).not.toContain("'subtree'");
  });

  it('reaches the store through the page, never from the menu host', () => {
    // The host performs every menu action, but the tab store lives above the
    // outlet where neither it nor either mount can see it — so this action
    // arrives the way `focus` does, as a callback the page supplies.
    expect(MENU_HOST).toContain('onOpenInNewTab(id)');
    expect(MENU_HOST).not.toContain('useTabStore');
    // It may NAME the transition in prose — it does, to say where the framing
    // went — but reaching the store to call one would be the second route to
    // a tab that the callback exists to prevent.
    expect(MENU_HOST).not.toMatch(/\bopenTab\(/);
  });

  it('raises no camera event of its own — the new tab is born wanting one', () => {
    // The channel the host holds is the ACTIVE tab's, and the active tab is
    // the one being left. A raise here would frame the canvas the reader is
    // walking away from, so the framing belongs in `openTab` and nowhere else.
    const arm = MENU_HOST.slice(
      MENU_HOST.indexOf("case 'open-in-new-tab':"),
      MENU_HOST.indexOf("case 'show-neighbourhood':"),
    );
    expect(arm).not.toMatch(/\braise\(/);
    expect(STORE).toContain("raiseCamera(next, { kind: 'focus-change', focusId: opened.focus })");
  });

  it('is the same transition the strip’s `+` calls, with an argument', () => {
    // One spawn path, two callers — and the third, `ork zoom --new-tab`
    // (`01m12rhw2d`), inherits it rather than adding a fourth.
    expect(STRIP).toContain('store.openTab()');
    expect(STORE).toContain('openTab: (at) => commit(openTab(state, at)),');
  });

  it('does not let a region change answer for the frame the new tab is owed', () => {
    // The one thing that had to move in the canvas for this to work. A tab
    // spawned at a node arrives with a selection, so the panel opens, so
    // `refit` changes on the next commit and a `region-refit` goes up —
    // carrying `showingRef`, which still describes the tab being LEFT. Last
    // raise wins, so that would replace the frame with the outgoing tab's
    // framing, and the reader would land on the whole graph instead of the
    // node they picked. Cleared only when a request is banked: `+` copies the
    // view on screen, and there the outgoing description is still true.
    const CANVAS = read('../canvas/Canvas.tsx');
    const swap = CANVAS.slice(
      CANVAS.indexOf('const shownTabRef'),
      CANVAS.indexOf('Applying the pending intent'),
    );
    // Named from the pending move rather than nulled: the refit is the
    // correction that makes the frame land, because `fitBounds` frames against
    // the size xyflow has MEASURED and its ResizeObserver has not seen the
    // panel open yet. Silencing it leaves the node sitting under the panel.
    const guard = 'if (cameraRequest) showingRef.current = showingFor(cameraRequest.intent);';
    expect(swap).toContain(guard);
    expect(swap.indexOf(guard)).toBeLessThan(swap.indexOf('if (!tabViewport) return;'));
  });

  it('waits two animation frames before re-framing for the new region', () => {
    // The other half of the same bug. `fitBounds` frames against the size
    // xyflow has MEASURED, and a ResizeObserver is delivered after layout —
    // which is after this frame's animation callbacks. One rAF is still ahead
    // of the measurement, so the refit re-framed against the very size it was
    // raised to correct, and the node landed half a panel to the right, under
    // the panel that had just opened.
    const CANVAS = read('../canvas/Canvas.tsx');
    const refit = CANVAS.slice(
      CANVAS.indexOf("The canvas's region changed shape"),
      CANVAS.indexOf('}, [refit, raise]);'),
    );
    expect(refit.match(/requestAnimationFrame\(/g)).toHaveLength(2);
    expect(refit).toContain("raise({ kind: 'region-refit', showing: showingRef.current })");
    // Both are cancelled, or a switch away mid-defer leaves one to fire into a
    // canvas that has moved on.
    expect(refit).toContain('cancelAnimationFrame(first)');
    expect(refit).toContain('cancelAnimationFrame(second)');
  });

  it('lets a CLI zoom spawn one only through this same path, and only on the flag', () => {
    // Decision `01m11eymwk` §3 said a zoom never spawns, and `01m12qxf1r` §6
    // amends that for `--new-tab` ALONE. So the old guard — the zoom wiring
    // having no access to `openTab` at all — is deliberately relaxed here, and
    // re-pinned one notch tighter: the wiring reaches a spawn through exactly
    // ONE named handler, and that handler is fed the `open` field of an action
    // `canvas/zoom.ts` fills for the flagged arm and leaves null otherwise
    // (`zoom.test.ts` drives both arms). The plain arm is still spawn-free by
    // construction: `raise` and `select` are the active tab's channel and the
    // active tab's move, and neither can reach the store.
    const zoomWiring = PAGE.slice(
      PAGE.indexOf('useZoomEvents({'),
      PAGE.indexOf('});', PAGE.indexOf('useZoomEvents({')),
    );
    expect(zoomWiring).toContain('openTab: openNeighbourhoodTab,');
    // One route in, not two: the page must not spawn inline beside the
    // handler, which would be a second set of answers about the new tab.
    expect(zoomWiring).not.toMatch(/store\.openTab\(/);
    expect(zoomWiring.match(/\bopenTab\b/g)).toHaveLength(1);
  });

  it('spawns the CLI’s tab on the store’s transition, and decides nothing about it', () => {
    // The root, the depth and the anchor are composed in `canvas/zoom.ts`,
    // which is where what `--new-tab` MEANS lives. The page performs it. A
    // `ROOT` or a `DEFAULT_HOPS` spelled out in this callback would be a
    // second copy of the ruling, drifting the moment the first one moved.
    const spawn = PAGE.slice(
      PAGE.indexOf('const openNeighbourhoodTab'),
      PAGE.indexOf('const showNeighbourhood'),
    );
    expect(spawn).toContain('store.openTab({ focus: at.focus, sel: at.sel })');
    expect(spawn).toContain('store.setNeighbourhood(at.near)');
    expect(spawn).not.toMatch(/\bROOT\b/);
    expect(spawn).not.toMatch(/DEFAULT_HOPS|hops:/);
  });

  it('does NOT arm a filter edit for the CLI’s tab — the frame is its own answer', () => {
    // The difference between this and the node menu's **show neighbourhood**,
    // and the one thing about `--new-tab` that is easy to get wrong. The menu
    // arms because the re-frame IS its camera answer and it raises nothing
    // else. This gesture already has one waiting — the `menu-zoom` the
    // listener raises next — and an armed edit would re-frame to the whole
    // neighbourhood on top of it. Last raise wins, so the reader would land on
    // the neighbourhood instead of the node the agent named.
    const spawn = PAGE.slice(
      PAGE.indexOf('const openNeighbourhoodTab'),
      PAGE.indexOf('const showNeighbourhood'),
    );
    expect(spawn).not.toMatch(/\barmFilterEdit\(/);
  });
});

describe('the node menu anchors the neighbourhood, and arms the edit beside it', () => {
  // Ticket `01m12rhvf0`, ruling `01m12qxf1r` §5. The same kind of claim as the
  // spawn above: which values reach what, read off the source, because driving
  // it would need a canvas, a daemon and a router.

  const ANCHOR = PAGE.slice(
    PAGE.indexOf('const showNeighbourhood'),
    PAGE.indexOf('const prefs = useCanvasPrefs()'),
  );

  it('sets the anchor through the store’s own transition, at the ruled depth', () => {
    expect(ANCHOR).toContain('store.setNeighbourhood({ anchor: id, hops: DEFAULT_HOPS })');
    // `DEFAULT_HOPS`, never a literal 2: the ruling's default belongs to the
    // filter module, and a second copy at the caller is a second answer to
    // "how near is near" that nothing would keep in step.
    expect(ANCHOR).not.toMatch(/hops:\s*\d/);
  });

  it('arms a filter edit beside it — that is what re-frames the canvas', () => {
    // `setNeighbourhood` deliberately arms nothing of its own: the two callers
    // want different camera answers, and this is the one that wants the rail's.
    // Setting an anchor is a filter gesture, so the canvas frames what is left
    // of the graph (`01m023hm25`), exactly as it does for a status toggle.
    expect(ANCHOR).toContain('store.armFilterEdit()');
    expect(STORE).toContain('setNeighbourhood: (near) => commit(setNeighbourhood(state, near)),');
    expect(STORE).toContain('armFilterEdit: () => commit(armFilterEdit(state)),');
  });

  it('reaches the store through the page, never from the menu host', () => {
    // Same reason as the spawn: the store lives above the outlet, where
    // neither the host nor either mount can see it.
    expect(MENU_HOST).toContain('onShowNeighbourhood(id)');
    expect(MENU_HOST).not.toMatch(/\bsetNeighbourhood\(/);
    expect(MENU_HOST).not.toMatch(/\barmFilterEdit\(/);
  });

  it('raises no camera event of its own — the armed edit is the camera answer', () => {
    // A `menu-zoom` on top of the arm would be a second answer to one gesture,
    // and the two would name different subjects: the node, and what is left of
    // the graph around it. Last raise wins, so the reader would get whichever.
    const arm = MENU_HOST.slice(
      MENU_HOST.indexOf("case 'show-neighbourhood':"),
      MENU_HOST.indexOf("case 'collapse':"),
    );
    expect(arm).not.toMatch(/\braise\(/);
  });

  it('does not open a tab — the neighbourhood lands on the tab you are in', () => {
    // Per-tab is the ruling's whole point (§4), and the tab it applies to is
    // the active one. `--new-tab` is N3's (`01m12rhw2d`), on `openTab`.
    expect(ANCHOR).not.toMatch(/\bopenTab\(/);
  });

  it('names the anchor for the rail from the WHOLE tree, not the projection', () => {
    // An anchor filtered off its own canvas still has a name; an anchor the
    // graph no longer holds does not, and the chip shows the short id then.
    expect(PAGE).toContain('const anchorTitle = filter.neighbourhood');
    expect(PAGE).toContain('tree.byId.get(filter.neighbourhood.anchor)?.fm.title ?? null');
    expect(PAGE).toContain('anchorTitle={anchorTitle}');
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

// ── T2: the strip, and what a switch must not do ─────────────────────────

const CANVAS = read('../canvas/Canvas.tsx');
const STRIP = read('./TabStrip.tsx');

describe('the strip is chrome for the window, not for the page', () => {
  it('is mounted in the shell, under the header and above the outlet', () => {
    expect(ROUTES).toContain('<TabStrip />');
    expect(ROUTES.indexOf('<TabStrip />')).toBeGreaterThan(ROUTES.indexOf('</header>'));
    expect(ROUTES.indexOf('<TabStrip />')).toBeLessThan(ROUTES.indexOf('<Outlet />'));
  });

  it('subscribes to the store itself rather than being handed the tabs', () => {
    // The shell holds the connection banner and the drafts transport, and a
    // camera raise has nothing to do with either. Subscribing down here is
    // what keeps a filter keystroke from re-rendering all of it.
    expect(STRIP).toContain('useTabsState()');
    expect(ROUTES).not.toContain('useTabsState');
  });

  it('never navigates — every control writes the store', () => {
    // Same rule as the page: the URL mirrors the active tab, so a tab click
    // moves the tab and the address bar follows. A navigation here would be a
    // second answer to "which tab is on screen".
    expect(STRIP).not.toContain('useNavigate');
    expect(STRIP).toContain('store.setActive(');
    expect(STRIP).toContain('store.closeTab(');
    expect(STRIP).toContain('store.openTab()');
  });
});

describe('the tab list is never in the URL', () => {
  it('lives in local state, per registration, and no longer in web storage', () => {
    // The web-storage lifetime is over (`01M21W86W9`): the tab list is durable
    // now, keyed by registration, and the only reader and writer are the
    // arrangement's own. A `sessionStorage` key left anywhere in here would be
    // a second copy of the tab list with a different lifetime.
    expect(BINDING).toContain('restoredView(repo)?.tabs');
    expect(BINDING).toContain('saveTabs(repo, snapshot)');
    // The prose still names the storage it replaced; the code must not touch
    // it, so the claim is about calls rather than about the word.
    expect(BINDING).not.toMatch(/globalThis\.sessionStorage/);
    expect(PERSIST).not.toMatch(/globalThis\.sessionStorage/);
    expect(PERSIST).not.toContain('repoScopedKey');
  });

  it('holds one store per registration, outside React', () => {
    // A window switches between the repositories it has open without
    // reloading, so a store created inside the provider would be destroyed by
    // the very switch it exists to survive (specification `01M21RJYQP`,
    // decision 7).
    expect(BINDING).toContain('tabStoreFor(repo ?? \'\'');
    expect(BINDING).not.toContain('useState(');
  });

  it('is not something the strip could put in a URL even by accident', () => {
    // `validateCanvasSearch` already drops `?tab=` (routes.tsx says so in as
    // many words). The strip has no way to build a URL at all: it does not
    // reach the router, and it does not reach the one module every navigation
    // in this app is built from.
    expect(STRIP).not.toMatch(/\btab=/);
    expect(STRIP).not.toContain('canvasSearch');
    expect(STRIP).not.toContain('canvasNavigation');
  });
});

describe('a tab switch restores, it does not re-frame', () => {
  // The load-bearing claim of this ticket, and one this app's tooling cannot
  // drive: it needs a mounted xyflow, a layout worker and a daemon. So it is
  // made against the source, the same way the URL mirror's is above.

  it('tells the canvas WHICH tab it is drawing', () => {
    // One canvas serves every tab, so a switch reaches it as its props
    // changing underneath it. Without the id it cannot tell a switch from a
    // drill-in — they change the focus in exactly the same way.
    expect(PAGE).toContain('tabId={tab.id}');
    expect(CANVAS).toContain('tabId,');
  });

  it('keys the focus raiser by tab, so a switch frames nothing', () => {
    const raiser = CANVAS.slice(
      CANVAS.indexOf('const framedRef'),
      CANVAS.indexOf('}, [focusId, tabId, raise]);'),
    );
    expect(raiser).toContain('if (previous !== null && previous.tab !== tabId) return;');
    expect(raiser).toContain("raise({ kind: 'focus-change', focusId })");
  });

  it('keys the filter marker by tab too, and does NOT make the counter shared', () => {
    // `filter.edits` is per-tab, so switching between two filtered tabs
    // changes it — and that is a different tab's history arriving, not a
    // gesture. Sharing the counter would fix the symptom by putting one tab's
    // gesture on another tab's camera.
    const arm = CANVAS.slice(
      CANVAS.indexOf('const armedRef'),
      CANVAS.indexOf('}, [filterEdit, tabId]);'),
    );
    expect(arm).toContain('if (previous !== tabId) return;');
    expect(STORE).toContain('filter: { ...tab.filter, edits: tab.filter.edits + 1 }');
  });

  it('carries the viewport across the switch, in a LAYOUT effect', () => {
    // Where a canvas actually is lives inside xyflow, and there is one xyflow
    // here. After paint, every switch would show one frame of the outgoing
    // tab's viewport under the incoming tab's canvas.
    const swap = CANVAS.slice(
      CANVAS.indexOf('const shownTabRef'),
      CANVAS.indexOf('], [tabId, tabViewport'),
    );
    expect(CANVAS).toContain('useLayoutEffect(() => {\n    const left = shownTabRef.current;');
    expect(swap).toContain('stashViewport(left, getViewport());');
    expect(swap).toContain('setViewport(tabViewport);');
    // A re-frame armed in the tab being left would otherwise resolve against
    // the drawing of the tab being arrived in.
    expect(swap).toContain('setReframe(null);');
  });

  it('stashes by id, because the active tab has already moved by then', () => {
    expect(STORE).toContain('export function stashViewport(');
    expect(STORE).toMatch(/stashViewport:\s*\(id, viewport\) =>/);
  });
});

describe('the last tab cannot close', () => {
  it('is refused in the store, not merely undrawn in the strip', () => {
    // `activeTab` is total because the list is never empty, and every consumer
    // is written without a "no canvas" branch on the strength of that.
    expect(STORE).toContain('if (state.tabs.length <= 1) return state;');
    expect(STRIP).toContain('const closable = tabs.length > 1;');
  });
});
