import { useEffect, useState } from "react";
import { TerminalPane } from "./terminal/TerminalPane";
import { CanvasPane } from "./canvas/CanvasPane";
import { useFrameStats } from "./fps";
import { runtimeLabel, webviewHint } from "./runtime";

type View = "terminal" | "canvas" | "split";

function FpsMeter() {
  const { fps, worstMs, longFrames } = useFrameStats();
  const cls = fps >= 50 ? "good" : fps >= 30 ? "warn" : "bad";
  return (
    <div className="fps-meter">
      <span className={`fps ${cls}`}>{fps} fps</span>
      <span className="fps-detail">
        worst {Math.round(worstMs)} ms · {longFrames} long
      </span>
    </div>
  );
}

export default function App() {
  const [view, setView] = useState<View>("terminal");
  const [runtime, setRuntime] = useState("…");

  useEffect(() => {
    runtimeLabel().then(setRuntime);
  }, []);

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          <strong>ork</strong> step-0 webview spike
        </div>
        <nav className="tabs">
          {(["terminal", "canvas", "split"] as View[]).map((v) => (
            <button
              key={v}
              className={view === v ? "tab active" : "tab"}
              onClick={() => setView(v)}
            >
              {v}
            </button>
          ))}
        </nav>
        <div className="runtime">
          {runtime} · {webviewHint()}
        </div>
        <FpsMeter />
      </header>

      <main className={`panes ${view}`}>
        <section
          className="pane"
          style={{ display: view !== "canvas" ? "flex" : "none" }}
        >
          <TerminalPane active={view !== "canvas"} />
        </section>
        <section
          className="pane"
          style={{ display: view !== "terminal" ? "flex" : "none" }}
        >
          <CanvasPane active={view !== "terminal"} />
        </section>
      </main>
    </div>
  );
}
