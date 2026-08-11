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

The Tauri chassis is deliberately empty — no commands, no plugins. The design
doc reserves IPC for shell chrome; render throughput is the webview's own
problem, and that's the only thing on trial here. The app also runs in a plain
browser (`npm run dev`) for a Chrome/Safari baseline, and the header says which
engine you're actually in — numbers from Chromium prove nothing about
WKWebView.

## Running it

Prereqs: Node 20+, Rust stable, and on macOS the Xcode command-line tools.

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

(Bundling is off in `tauri.conf.json` — no icons, no installer; the spike is
the binary. `npm run dev` alone serves the same app to a normal browser for
baseline comparison.)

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

## Recording the verdict

Paste the run summaries (both panes accumulate them in the green results strip)
into the decision: per the design doc this becomes a `decision` node on the
orchestrator branch once `ork init` exists; until then, a note in the PR/commit
that closes the spike is enough.
