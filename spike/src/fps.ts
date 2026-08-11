import { useEffect, useState } from "react";

export interface FrameStats {
  fps: number; // frames rendered in the last second
  worstMs: number; // worst frame delta seen in the last 5 s
  longFrames: number; // cumulative frames > 50 ms since mount
}

// Global rAF-based frame meter. State updates are throttled to 4 Hz so the
// meter itself stays out of the measurement.
export function useFrameStats(): FrameStats {
  const [stats, setStats] = useState<FrameStats>({
    fps: 0,
    worstMs: 0,
    longFrames: 0,
  });

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastFlush = last;
    let longFrames = 0;
    // ring of [timestamp, deltaMs]
    const deltas: { t: number; d: number }[] = [];

    const tick = (now: number) => {
      const d = now - last;
      last = now;
      deltas.push({ t: now, d });
      if (d > 50) longFrames++;
      while (deltas.length > 0 && now - deltas[0].t > 5000) deltas.shift();

      if (now - lastFlush > 250) {
        lastFlush = now;
        const oneSecond = deltas.filter((x) => now - x.t <= 1000);
        const worstMs = deltas.reduce((m, x) => Math.max(m, x.d), 0);
        setStats({ fps: oneSecond.length, worstMs, longFrames });
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

  return stats;
}

// Standalone recorder for bounded stress runs (canvas sweeps, jiggle). The
// caller pumps it from its own rAF loop; summary() closes the run.
export class FrameRecorder {
  private deltas: number[] = [];
  private lastT: number | null = null;

  sample(now: number) {
    if (this.lastT !== null) this.deltas.push(now - this.lastT);
    this.lastT = now;
  }

  summary(): { avgFps: number; worstMs: number; frames: number } {
    if (this.deltas.length === 0) return { avgFps: 0, worstMs: 0, frames: 0 };
    const total = this.deltas.reduce((a, b) => a + b, 0);
    return {
      avgFps: Math.round(1000 / (total / this.deltas.length)),
      worstMs: Math.round(Math.max(...this.deltas)),
      frames: this.deltas.length,
    };
  }
}
