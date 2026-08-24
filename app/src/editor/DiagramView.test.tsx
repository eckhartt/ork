import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DiagramView } from './DiagramView.js';

/**
 * The diagram surface as actual markup. What these pin is the security
 * contract: the body reaches the page only as an iframe srcdoc, under a
 * sandbox that never carries allow-scripts — with the Tauri CSP at null,
 * that attribute is the whole defence.
 */
const html = (source: string): string =>
  renderToStaticMarkup(createElement(DiagramView, { source }));

describe('DiagramView', () => {
  it('renders the body as iframe srcdoc, never into the document', () => {
    const out = html('<h1>diagram</h1><script>alert(1)</script>');
    expect(out).toContain('<iframe');
    // The body lives in the srcdoc attribute, escaped — nowhere in the page
    // does it appear as live markup.
    expect(out).toContain('srcDoc="&lt;h1&gt;diagram&lt;/h1&gt;&lt;script&gt;alert(1)&lt;/script&gt;"');
    expect(out).not.toContain('<script');
  });

  it('sandboxes without allow-scripts', () => {
    const out = html('<p>x</p>');
    expect(out).toContain('sandbox="allow-same-origin"');
    expect(out).not.toContain('allow-scripts');
  });

  it('shows a hint instead of an empty frame for a blank body', () => {
    const out = html('   \n');
    expect(out).not.toContain('<iframe');
    expect(out).toContain('No diagram yet');
  });
});
