import { useEffect, useId, useMemo, useRef, type CSSProperties } from 'react';
import rig from '../../../assets/mascot/rave-orc.svg?raw';
import { blendPose, nextMove, PALETTES, poseTransforms, REST, samplePose, type DanceMode, type DanceMove, type Pose } from './moves';
import './rave-orc.css';

export type RaveOrcProps = {
  mode?: DanceMode;
  playing?: boolean;
  /** Set false only after an explicit request to animate. */
  respectReducedMotion?: boolean;
  bpm?: number;
  energy?: number;
  palette?: number;
  size?: number | string;
  lights?: boolean;
  className?: string;
  onMoveChange?: (move: DanceMove) => void;
};

/** A decorative, silent mascot. No transport, storage, or app-state dependencies. */
export function RaveOrc({ mode = 'auto', playing = true, respectReducedMotion = true, bpm = 128, energy = 1, palette = 0, size = 112, lights = true, className = '', onMoveChange }: RaveOrcProps) {
  const host = useRef<HTMLDivElement>(null);
  const uniqueId = useId().replace(/[^a-zA-Z0-9]/g, '');
  // Keep the injected subtree stable: React must not replace the SVG nodes
  // while the animation clock holds references to its articulated parts.
  const artwork = useMemo(() => <div className="rave-orc__art" dangerouslySetInnerHTML={{
    __html: rig.replaceAll('ork-', `ork-${uniqueId}-`),
  }} />, [uniqueId]);
  const settings = useRef({ mode, playing, respectReducedMotion, bpm, energy, onMoveChange });
  const colors = PALETTES[palette] ?? PALETTES[0];
  useEffect(() => { settings.current = { mode, playing, respectReducedMotion, bpm, energy, onMoveChange }; }, [mode, playing, respectReducedMotion, bpm, energy, onMoveChange]);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const parts = new Map(Array.from(element.querySelectorAll<SVGElement>('[data-part]')).map(part => [part.dataset.part!, part]));
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    let inView = true, frame = 0, last = 0, beat = 0, phrase = 0, transition = 1;
    let active: DanceMove = settings.current.mode === 'auto' ? 'groove' : settings.current.mode;
    let previous: Pose = REST, current: Pose = REST;
    const paint = (pose: Pose) => {
      for (const [name, transform] of Object.entries(poseTransforms(pose))) parts.get(name)?.setAttribute('transform', transform);
    };
    const tick = (now: number) => {
      frame = requestAnimationFrame(tick);
      if (now - last < 1000 / 30) return;
      const elapsed = last ? Math.min((now - last) / 1000, .1) : 0;
      last = now;
      const opts = settings.current;
      if (!opts.playing || !inView || document.hidden || (opts.respectReducedMotion && motion.matches)) return;
      const advance = elapsed * Math.min(180, Math.max(60, opts.bpm)) / 60;
      beat += advance;
      phrase += advance;
      const requested = opts.mode === 'auto' ? (phrase >= 8 ? nextMove(active) : active) : opts.mode;
      if (requested !== active) {
        previous = current;
        active = requested;
        phrase = 0;
        transition = 0;
        opts.onMoveChange?.(active);
      }
      transition = Math.min(1, transition + advance);
      current = blendPose(previous, samplePose(active, beat, opts.energy), transition);
      paint(current);
    };
    // Stop scheduling entirely when paused, hidden, offscreen, or reduced motion is requested.
    const sync = () => {
      cancelAnimationFrame(frame);
      last = 0;
      const reduceMotion = settings.current.respectReducedMotion && motion.matches;
      if (reduceMotion) { current = REST; paint(REST); }
      if (settings.current.playing && inView && !document.hidden && !reduceMotion) frame = requestAnimationFrame(tick);
    };
    const observer = new IntersectionObserver(entries => { inView = entries[0]?.isIntersecting ?? true; sync(); });
    observer.observe(element);
    const onVisibility = () => sync();
    document.addEventListener('visibilitychange', onVisibility);
    motion.addEventListener('change', sync);
    // Prop changes dispatch here so the animation clock survives tempo/palette changes.
    element.addEventListener('ork-rave-settings', sync);
    settings.current.onMoveChange?.(active);
    sync();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      motion.removeEventListener('change', sync);
      element.removeEventListener('ork-rave-settings', sync);
    };
  }, []);
  useEffect(() => { host.current?.dispatchEvent(new Event('ork-rave-settings')); }, [playing, mode, respectReducedMotion]);

  return <div
    ref={host}
    aria-hidden="true"
    className={`rave-orc ${lights ? 'rave-orc--lights' : ''} ${className}`}
    data-playing={playing}
    style={{ width: size, '--rave-primary': colors.primary, '--rave-secondary': colors.secondary } as CSSProperties}
  ><div className="rave-orc__aura" />{artwork}</div>;
}
