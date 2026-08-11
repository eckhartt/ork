import { useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import { buildLinePool } from "./flood";

const RATES: { label: string; lps: number | null }[] = [
  { label: "2,000 lines/s", lps: 2_000 },
  { label: "10,000 lines/s", lps: 10_000 },
  { label: "50,000 lines/s", lps: 50_000 },
  { label: "unthrottled", lps: null },
];

// Above this many bytes queued in xterm's parser we stop producing until it
// drains — mirrors how a real PTY/WebSocket feed would apply backpressure.
const HIGH_WATER = 1024 * 1024;
// Bound per-tick string assembly so the producer can't dominate a frame.
const MAX_LINES_PER_TICK = 12_000;

interface FloodStats {
  procLps: number;
  mbps: number;
  totalLines: number;
  pendingKb: number;
  worstGapMs: number;
}

const ZERO: FloodStats = {
  procLps: 0,
  mbps: 0,
  totalLines: 0,
  pendingKb: 0,
  worstGapMs: 0,
};

export function TerminalPane({ active }: { active: boolean }) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  const [renderer, setRenderer] = useState<"webgl" | "dom" | "-">("-");
  const [running, setRunning] = useState(false);
  const [rateIdx, setRateIdx] = useState(1);
  const [stats, setStats] = useState<FloodStats>(ZERO);
  const [results, setResults] = useState<string[]>([]);

  // Everything the rAF loop touches lives in one ref so the loop is created
  // once and never goes stale.
  const eng = useRef({
    running: false,
    lps: RATES[1].lps as number | null,
    pool: [] as string[],
    poolIdx: 0,
    carry: 0,
    pendingBytes: 0,
    producedLines: 0,
    processedLines: 0,
    processedBytes: 0,
    lastTick: 0,
    worstGapMs: 0,
    runStart: 0,
    // rolling window for the live rate readout
    winLines: 0,
    winBytes: 0,
    winStart: 0,
  });

  useEffect(() => {
    const host = hostRef.current!;
    const term = new Terminal({
      scrollback: 10_000,
      fontSize: 12,
      fontFamily: "ui-monospace, Menlo, Monaco, monospace",
      cursorBlink: false,
      theme: {
        background: "#0c0e12",
        foreground: "#c6ccd6",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);

    // WebGL is the renderer ork would ship with. Whether it works at all in
    // this webview is itself a spike datum, so failure is reported, not hidden.
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => {
        webgl.dispose();
        setRenderer("dom");
        term.writeln("\x1b[33mWebGL context lost — fell back to DOM renderer\x1b[0m");
      });
      term.loadAddon(webgl);
      setRenderer("webgl");
    } catch (e) {
      setRenderer("dom");
      term.writeln(`\x1b[33mWebGL addon failed to load: ${String(e)}\x1b[0m`);
    }

    fit.fit();
    term.writeln("ork webview spike — terminal flood");
    term.writeln("pick a rate and hit start; watch the fps meter top-right.");
    term.writeln("");

    termRef.current = term;
    fitRef.current = fit;
    eng.current.pool = buildLinePool();

    const ro = new ResizeObserver(() => {
      // fit() throws if the host has zero size (hidden tab)
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    });
    ro.observe(host);

    let raf = 0;
    const tick = (now: number) => {
      const e = eng.current;
      const dt = e.lastTick ? (now - e.lastTick) / 1000 : 0;
      e.lastTick = now;

      if (e.running && dt > 0) {
        if (dt * 1000 > e.worstGapMs) e.worstGapMs = dt * 1000;

        let n: number;
        if (e.lps === null) {
          n = e.pendingBytes < HIGH_WATER ? 4000 : 0;
        } else {
          e.carry += e.lps * dt;
          n = Math.floor(e.carry);
          e.carry -= n;
          if (e.pendingBytes >= HIGH_WATER) n = 0; // drop production, not data
        }
        n = Math.min(n, MAX_LINES_PER_TICK);

        if (n > 0) {
          const parts: string[] = new Array(n);
          for (let i = 0; i < n; i++) {
            parts[i] = e.pool[e.poolIdx];
            e.poolIdx = (e.poolIdx + 1) % e.pool.length;
          }
          const chunk = parts.join("");
          const bytes = chunk.length;
          e.pendingBytes += bytes;
          e.producedLines += n;
          term.write(chunk, () => {
            e.pendingBytes -= bytes;
            e.processedLines += n;
            e.processedBytes += bytes;
            e.winLines += n;
            e.winBytes += bytes;
          });
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);

    const statTimer = window.setInterval(() => {
      const e = eng.current;
      const now = performance.now();
      const winDt = (now - e.winStart) / 1000;
      setStats({
        procLps: winDt > 0 ? Math.round(e.winLines / winDt) : 0,
        mbps: winDt > 0 ? e.winBytes / winDt / 1e6 : 0,
        totalLines: e.processedLines,
        pendingKb: Math.round(e.pendingBytes / 1024),
        worstGapMs: Math.round(e.worstGapMs),
      });
      e.winLines = 0;
      e.winBytes = 0;
      e.winStart = now;
    }, 500);

    return () => {
      cancelAnimationFrame(raf);
      clearInterval(statTimer);
      ro.disconnect();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (active) fitRef.current?.fit();
  }, [active]);

  const start = () => {
    const e = eng.current;
    e.lps = RATES[rateIdx].lps;
    e.carry = 0;
    e.producedLines = 0;
    e.processedLines = 0;
    e.processedBytes = 0;
    e.worstGapMs = 0;
    e.winLines = 0;
    e.winBytes = 0;
    e.winStart = performance.now();
    e.runStart = performance.now();
    e.running = true;
    setRunning(true);
  };

  const stop = () => {
    const e = eng.current;
    e.running = false;
    setRunning(false);
    const secs = (performance.now() - e.runStart) / 1000;
    if (secs < 0.5) return;
    const avgLps = Math.round(e.processedLines / secs);
    const mb = e.processedBytes / 1e6;
    setResults((r) => [
      `${renderer} · target ${RATES[rateIdx].label} · avg ${avgLps.toLocaleString()} lines/s · ${(mb / secs).toFixed(1)} MB/s · worst gap ${Math.round(e.worstGapMs)} ms · ${e.processedLines.toLocaleString()} lines in ${secs.toFixed(1)} s`,
      ...r,
    ]);
  };

  return (
    <>
      <div className="pane-controls">
        <span className="badge">xterm.js</span>
        <select
          value={rateIdx}
          disabled={running}
          onChange={(ev) => setRateIdx(Number(ev.target.value))}
        >
          {RATES.map((r, i) => (
            <option key={r.label} value={i}>
              {r.label}
            </option>
          ))}
        </select>
        {running ? (
          <button className="danger" onClick={stop}>
            stop
          </button>
        ) : (
          <button className="primary" onClick={start}>
            start flood
          </button>
        )}
        <button
          disabled={running}
          onClick={() => termRef.current?.clear()}
        >
          clear
        </button>
        <span className="badge">renderer: {renderer}</span>
      </div>
      <div className="stat-row">
        <span>
          <b>{stats.procLps.toLocaleString()}</b> lines/s
        </span>
        <span>
          <b>{stats.mbps.toFixed(1)}</b> MB/s
        </span>
        <span>
          <b>{stats.totalLines.toLocaleString()}</b> total
        </span>
        <span>
          <b>{stats.pendingKb}</b> KB queued
        </span>
        <span>
          <b>{stats.worstGapMs}</b> ms worst gap
        </span>
      </div>
      <div className="pane-body">
        <div className="term-host" ref={hostRef} />
      </div>
      {results.length > 0 && (
        <div className="results">
          {results.map((r, i) => (
            <div key={i}>{r}</div>
          ))}
        </div>
      )}
    </>
  );
}
