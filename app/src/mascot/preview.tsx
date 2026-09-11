import { StrictMode, useEffect, useState, type CSSProperties } from 'react';
import { createRoot } from 'react-dom/client';
import { RaveOrc } from './RaveOrc';
import { MOVES, PALETTES, type DanceMode, type DanceMove } from './moves';
import { downloadSheet } from './export';
import './preview.css';

function Preview() {
  const [mode, setMode] = useState<DanceMode>('auto');
  const [active, setActive] = useState<DanceMove>('groove');
  const [playing, setPlaying] = useState(true);
  const [bpm, setBpm] = useState(128);
  const [energy, setEnergy] = useState(1);
  const [palette, setPalette] = useState(0);
  const [lights, setLights] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [message, setMessage] = useState('');
  const [reducedMotion, setReducedMotion] = useState(() => matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const media = matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setReducedMotion(media.matches);
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);
  const selected = MOVES.find(move => move.id === active)!;
  const colors = PALETTES[palette]!;
  async function exportCurrent() {
    setExporting(true); setMessage('');
    try { await downloadSheet(active, palette); setMessage('Sprite sheet saved. 48 frames, transparent PNG.'); }
    catch (error) { setMessage(error instanceof Error ? error.message : 'Could not export the sprite sheet.'); }
    finally { setExporting(false); }
  }
  return <div className="after-hours" style={{ '--acid': colors.primary, '--lilac': colors.secondary } as CSSProperties}>
    <header className="masthead"><a className="wordmark" href="/rave.html">ork<span>®</span></a><div className="edition">A LITTLE LESS GRIND.<br />A LITTLE MORE GROOVE.</div><span className="lab-tag">MASCOT STUDY / 001</span></header>
    <main>
      <section className="intro"><div><p className="eyebrow"><span /> THE OFFICIAL UNOFFICIAL AFTERPARTY</p><h1>Work hard.<br /><em>Ork harder.</em></h1></div><p className="intro-copy">Your tiny companion for the long build.<br />Twelve moves. Questionable footwork.<br />Immaculate commitment.</p></section>
      <section className="studio" aria-label="Dance preview">
        <div className={`stage ${lights ? '' : 'stage--quiet'}`}>
          <div className="stage-top"><span className="stage-label">AFTER HOURS</span><span className="live-label">{reducedMotion ? 'REDUCED MOTION' : playing ? 'IN THE GROOVE' : 'TAKING A BREATHER'}<i className={playing ? '' : 'is-paused'} /></span></div>
          <div className="stage-halo" /><div className="orbit orbit-one" /><div className="orbit orbit-two" />
          <span className="spark spark-one">✳</span><span className="spark spark-two">+</span><span className="spark spark-three">✧</span>
          <div className="hero-orc"><RaveOrc mode={mode} playing={playing} bpm={bpm} energy={energy} palette={palette} size={350} lights={lights} onMoveChange={setActive} /></div>
          <div className="stage-bottom"><div><span className="micro">NOW DANCING</span><h2>{selected.name}</h2><p>{selected.note}</p></div><div className="equalizer" data-playing={playing}>{[12,24,17,31,21,14,26].map((height,i) => <i key={i} style={{ height, animationDelay: `${-i * .19}s` }} />)}</div></div>
        </div>
        <aside className="deck"><div className="deck-heading"><h2>The moves</h2><span>12 IN ROTATION</span></div><button className="shuffle-button" aria-pressed={mode === 'auto'} onClick={() => setMode('auto')}><span>⤨</span> Shuffle the set <small>{mode === 'auto' ? 'ON' : 'OFF'}</small></button><div className="move-grid">{MOVES.map((move, i) => <button key={move.id} aria-pressed={mode === move.id} data-active={active === move.id} onClick={() => { setMode(move.id); setActive(move.id); }}><span>{String(i + 1).padStart(2, '0')}</span>{move.name}<i /></button>)}</div><div className="tempo"><label htmlFor="bpm">TEMPO <strong>{bpm} <span>BPM</span></strong></label><input id="bpm" type="range" min="90" max="160" value={bpm} onChange={e => setBpm(Number(e.target.value))} /></div><div className="energy"><label htmlFor="energy">ENERGY</label><select id="energy" value={energy} onChange={e => setEnergy(Number(e.target.value))}><option value={.55}>Just vibing</option><option value={1}>In the groove</option><option value={1.2}>Sent it</option></select></div><div className="transport"><button className="play-button" onClick={() => setPlaying(!playing)}>{playing ? 'Ⅱ  Pause the party' : '▷  Back to the party'}</button><button className="lights-button" aria-pressed={lights} onClick={() => setLights(!lights)} aria-label="Ambient lights" title="Ambient lights">☼</button></div></aside>
      </section>
      <section className="details"><div className="palette-picker"><span className="micro">PICK YOUR POTION</span><div>{PALETTES.map((item, i) => <button key={item.name} aria-label={item.name} title={item.name} aria-pressed={palette === i} onClick={() => setPalette(i)} style={{ '--swatch-a': item.primary, '--swatch-b': item.secondary } as CSSProperties} />)}<span>{colors.name}</span></div></div><div className="export"><button disabled={exporting} onClick={() => void exportCurrent()}>{exporting ? 'Making sprites…' : '↓  Export this move'}</button><span>48 FRAMES · TRANSPARENT PNG</span></div></section>
      <p className="export-message" role="status">{message || (reducedMotion ? 'Your system has reduced motion enabled. The mascot stays still.' : '')}</p>
      <section className="small-print"><div className="size-intro"><p className="eyebrow">BUILT FOR THE CORNER OF YOUR SCREEN</p><h2>A little morale.<br />A very small footprint.</h2><p>Silent by default. Pause whenever.<br />Respects your system’s reduced motion setting.</p></div><div className="size-sample"><div><RaveOrc mode={active} playing={playing} bpm={bpm} palette={palette} energy={energy} size={48} lights={lights} /></div><span>48 PX</span><p>A tiny nudge</p></div><div className="size-sample"><div><RaveOrc mode={active} playing={playing} bpm={bpm} palette={palette} energy={energy} size={80} lights={lights} /></div><span>80 PX</span><p>Desk companion</p></div><div className="size-sample"><div><RaveOrc mode={active} playing={playing} bpm={bpm} palette={palette} energy={energy} size={112} lights={lights} /></div><span>112 PX</span><p>Party of one</p></div></section>
    </main><footer><span>ork / small joys, shipped.</span><span>NO AUDIO. ALL ATTITUDE.</span></footer>
  </div>;
}
createRoot(document.getElementById('root')!).render(<StrictMode><Preview /></StrictMode>);
