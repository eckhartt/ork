import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RailOrc } from './RailOrc.js';

afterEach(() => vi.unstubAllGlobals());

describe.each([false, true])('orc controls (collapsed: %s)', (collapsed) => {
  function render(reducedMotion: boolean, playing: boolean | null = null) {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: reducedMotion }) });
    return renderToStaticMarkup(createElement(RailOrc, {
      collapsed, playing, onPlayingChange: vi.fn(),
    }));
  }

  it('offers pause when the system permits autoplay', () => {
    const html = render(false);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('title="pause the dancing orc"');
  });

  it('explains why it is still and offers play with reduced motion enabled', () => {
    const html = render(true);
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('title="reduced motion is on — click to let the orc dance"');
  });

  it('reflects an explicit play choice even with reduced motion enabled', () => {
    const html = render(true, true);
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('title="pause the dancing orc"');
  });

  it('offers resume after an explicit pause', () => {
    const html = render(false, false);
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain('title="resume the dancing orc"');
  });
});
