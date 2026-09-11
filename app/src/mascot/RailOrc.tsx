import { RaveOrc } from './RaveOrc.js';
import './rail-orc.css';

/** Fills the rail's spare space, leaving its filter controls in place. */
export function RailOrc({ collapsed, playing, onToggle }: {
  collapsed: boolean;
  playing: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="rail-orc" data-collapsed={collapsed}>
      <button
        type="button"
        className="rail-orc__toggle"
        aria-label="orc dance"
        aria-pressed={playing}
        title={playing ? 'pause the dancing orc' : 'resume the dancing orc'}
        onClick={onToggle}
      >
        <RaveOrc size="100%" playing={playing} />
      </button>
    </div>
  );
}
