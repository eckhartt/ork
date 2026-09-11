import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SaveNotice } from './SaveBanner.js';

/**
 * The visible state-save error and its Retry (`01M21W86W9`).
 *
 * "Show a visible state-save error on failed persistence, retain pending state
 * in memory, and offer Retry" (specification `01M21RJYQP`, decision 6). The
 * retaining is `saves.ts`'s and is tested there; this is the visible half.
 */

const draw = (state: { error: string | null; pending: number }, onRetry: (() => void) | null = () => {}) =>
  renderToStaticMarkup(createElement(SaveNotice, { state, onRetry }));

describe('the save banner', () => {
  it('draws nothing while everything has landed', () => {
    expect(draw({ error: null, pending: 0 })).toBe('');
    // Pending is not an error: a debounced save on its way is the ordinary
    // case, and a line about it would never be off.
    expect(draw({ error: null, pending: 3 })).toBe('');
  });

  it('names the failure in the service’s own words', () => {
    const html = draw({ error: 'the ork service refused it', pending: 1 });
    expect(html).toContain('arrangement not saved');
    expect(html).toContain('the ork service refused it');
  });

  it('offers Retry', () => {
    expect(draw({ error: 'offline', pending: 1 })).toContain('Retry');
  });

  it('draws the reason without a Retry where there is nothing to retry with', () => {
    const html = draw({ error: 'offline', pending: 1 }, null);
    expect(html).toContain('offline');
    expect(html).not.toContain('Retry');
  });

  it('never claims a save that has not landed', () => {
    // The one thing this line exists to prevent: a reader believing their
    // arrangement is stored when it is not.
    const html = draw({ error: 'offline', pending: 1 });
    expect(html).toContain('arrangement not saved');
    expect(html).not.toContain('arrangement saved');
  });
});

describe('there is no automatic retry behind it', () => {
  it('retries only when it is clicked', () => {
    const onRetry = vi.fn();
    draw({ error: 'offline', pending: 1 }, onRetry);
    expect(onRetry).not.toHaveBeenCalled();
  });
});
