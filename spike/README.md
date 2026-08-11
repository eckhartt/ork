# Step-0 webview spike

Zero ork code. This is the tripwire from the design doc: a scratch Tauri app
rendering the two heavy organs — a flooded xterm.js terminal and a
few-hundred-node xyflow canvas — in the **real WKWebView**. A pass locks Tauri
on evidence; a fail picks Electron with no sunk cost. Nothing here is reused by
ork proper; the whole directory is disposable once the verdict is recorded.

## What it tests

**Terminal pane** — xterm.js (WebGL renderer, DOM fallback) fed a synthetic
flood of ANSI-colored, unicode-sprinkled log lines at selectable rates
(2k / 10k / 50k lines/s, or unthrottled). Production is backpressured off
xterm's write queue, the way a real PTY/WebSocket feed would be. Live readout:
processed lines/s, MB/s, queued bytes, worst frame gap; each run appends a
summary line. Whether the WebGL addon initializes at all in WKWebView is itself
a datum — the renderer badge reports it.

**Canvas pane** — xyflow with an ork-shaped synthetic graph (parent tree +
sparse typed edges, custom node cards, minimap) at 100–1500 nodes, default 400.
Two scripted stress runs with recorded summaries:

- *pan/zoom sweep* (10 s) — the transform-only path, what a human does
  constantly; should be the cheap case.
- *jiggle* (5 s) — position updates on 10% of nodes every frame, the React
  reconciliation worst case (live layout changes, multi-drag).

Plus manual drag/pan/zoom with the always-on FPS meter (top right: rolling fps,
worst frame in 5 s, cumulative frames > 50 ms).

The Tauri chassis is deliberately empty — no commands, no IPC. The design
doc reserves IPC for shell chrome; render throughput is the webview's own
problem, and that's the only thing on trial here. One exception earned its
place: `tauri-plugin-macos-fps` (see Findings) — without it WKWebView's frame
pacing collapses under load and every other number is noise. The app also runs in a plain
browser (`npm run dev`) for a Chrome/Safari baseline, and the header says which
engine you're actually in — numbers from Chromium prove nothing about
WKWebView.

## Running it

Prereqs: Node 20.19+ (Vite 7 refuses older), Rust stable ≥ 1.85 (the dep tree
uses `edition2024`; a stale `rustup update stable` may first need
`rustup target remove --toolchain stable wasm32-wasi` if that deprecated
target blocks the update), and on macOS the Xcode command-line tools.

```sh
cd spike
npm install
npm run tauri dev        # quick loop (dev-mode React: expect slightly worse numbers)
```

For verdict-grade numbers, run release mode — dev builds carry unminified
React and the Vite dev server:

```sh
npm run tauri build -- --no-bundle
./src-tauri/target/release/ork-webview-spike
```

(Bundling is off in `tauri.conf.json` — no installer; the spike is the
binary. `src-tauri/icons/icon.png` is a placeholder that exists only because
`generate_context!` refuses to compile without it, bundling or not.
`npm run dev` alone serves the same app to a normal browser for baseline
comparison.)

## Verdict rubric (proposed — tune before judging)

The verdict must come from WKWebView on the Mac this tool will actually live
on. Run each stress at least twice; ignore the first (JIT/glyph-atlas warmup).

**Pass** — all of:

- WebGL renderer active; terminal sustains ≥ 20k lines/s with the UI ≥ 30 fps,
  no input lockup, and scrollback still scrolls during the flood.
- Canvas at 400 nodes: sweep avg ≥ 50 fps, manual pan/zoom feels continuous,
  jiggle avg ≥ 30 fps.
- No crash, no white screen, no runaway memory (watch the WebContent process
  in Activity Monitor — it should plateau).

**Fail** — any of: hard lockup or crash; WebGL unavailable *and* the DOM
renderer can't hold 10k lines/s at ≥ 20 fps; canvas sweep below ~30 fps at
400 nodes. Fail means the Electron escape hatch: a weekend port of the chassis
alone — the daemon is identical in both worlds.

Degraded-but-passing results (e.g. jiggle dips at 1500 nodes) are notes for
the canvas implementation, not vetoes — ork's canvas renders the children of
the focused node, not the whole graph at once.

## Findings (2026-08-11 — macOS 15.1, Apple Silicon, ProMotion display)

Initial runs looked like a fail: ~10 fps in WKWebView (dev *and* release) on
workloads Chrome handled at 120 fps, in both panes, with the WebGL renderer
active. Two distinct root causes, both fixed; verdict flipped to pass.

**1. WKWebView frame pacing, not raw speed.** On macOS 13–15 WebKit ships an
internal preference (`PreferPageRenderingUpdatesNear60FPSEnabled`) that caps
rendering updates near 60 fps regardless of display refresh — and under load
the cadence doesn't degrade gracefully like Chrome's compositor; it collapses
(60 → 30 → 10). `tauri-plugin-macos-fps` disables the preference via WebKit's
private `_features` API, after which the webview paces at native refresh
(~120 fps idle here). Caveats: private API, so Mac App Store distribution is
out while it's present; macOS 26 removes the cap and the plugin becomes a
no-op; non-macOS platforms are unaffected.

**2. Animated xyflow edges repaint the world.** The synthetic graph marked
"blocks" edges `animated: true`. xyflow implements that as a perpetual
`stroke-dashoffset` CSS animation, which invalidates the giant edge SVG every
frame, forever — even with the canvas otherwise idle. WebKit repaints those
viewport-spanning bezier paths at retina resolution and drowns: 4 fps at
400 nodes, which masqueraded as a node-count ceiling. With the "animated
edges" toggle off, the same machine renders **1500 nodes at 120 fps**. Rule
for ork proper: no dash-offset edge animation in WKWebView; style relation
kinds statically, or animate a cheap composited property (e.g. opacity) if
motion is truly wanted.

Supporting data: `onlyRenderVisibleElements` culling works as advertised —
zoomed into a cluster, the DOM held 4 of 400 nodes (the "in DOM" readout in
the stat row was added to verify this) — but it was irrelevant to the fps
problem, and edges that merely cross the viewport stay in the DOM regardless.
The Chrome-vs-WKWebView gap on identical hardware is exactly why the header
badge insists on naming the engine.

## Recording the verdict

Paste the run summaries (both panes accumulate them in the green results strip)
into the decision: per the design doc this becomes a `decision` node on the
orchestrator branch once `ork init` exists; until then, a note in the PR/commit
that closes the spike is enough.
