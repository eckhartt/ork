import { useEffect, useState } from 'react';
import { RaveOrc } from './RaveOrc.js';
import './rail-orc.css';

/** Fills the rail's spare space, leaving its filter controls in place. */
export function RailOrc({ collapsed, playing: preference, onPlayingChange }: {
  collapsed: boolean;
  /** null follows the system until the user chooses play or pause. */
  playing: boolean | null;
  onPlayingChange: (playing: boolean) => void;
}) {
  const [reducedMotion, setReducedMotion] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  );
  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const playing = preference ?? !reducedMotion;
  const title = playing ? 'pause the dancing orc'
    : preference === null && reducedMotion ? 'reduced motion is on — click to let the orc dance'
    : 'resume the dancing orc';

  return (
    <div className="rail-orc" data-collapsed={collapsed}>
      <button
        type="button"
        className="rail-orc__toggle"
        aria-label="orc dance"
        aria-pressed={playing}
        title={title}
        onClick={() => onPlayingChange(!playing)}
      >
        <RaveOrc size="100%" playing={playing} respectReducedMotion={preference === null} />
      </button>
    </div>
  );
}
