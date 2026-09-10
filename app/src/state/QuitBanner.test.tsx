import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { QuitNotice } from './QuitBanner.js';
import type { QuitBlocker, QuitState } from './quit.js';

/**
 * The choice a refused quit offers (`01M21W87VB`).
 *
 * "Any failure or unresolved conflicting copy keeps the window open with Retry
 * or explicit Quit and discard unsaved changes" (specification `01M21RJYQP`,
 * decision 7). Both of those are buttons, and the difference between them is
 * that one of them destroys text — so what each says has to be pinned, not
 * assumed.
 *
 * There is no DOM in this package, so this is the banner as a picture: what it
 * draws for a given state, with everything injected.
 */

const draw = (
  blockers: readonly QuitBlocker[],
  flushing = false,
  nameOf: (registration: string | null) => string | null = () => null,
) =>
  renderToStaticMarkup(
    createElement(QuitNotice, {
      state: { blockers, flushing } satisfies QuitState,
      nameOf,
      onRetry: vi.fn(),
      onDiscard: vi.fn(),
    }),
  );

describe('the refused-quit banner', () => {
  it('draws nothing while nothing is in the way', () => {
    // The ordinary case, and by far the commonest: a quit that goes.
    expect(draw([])).toBe('');
  });

  it('names every repository in the way, and what each is holding', () => {
    const html = draw(
      [
        { registration: 'reg-a', reason: 'one draft is still unsaved' },
        { registration: 'reg-b', reason: 'two drafts are waiting to be copied or discarded' },
      ],
      false,
      (registration) => (registration === 'reg-a' ? 'alpha' : 'beta'),
    );
    expect(html).toContain('alpha');
    expect(html).toContain('one draft is still unsaved');
    expect(html).toContain('beta');
    expect(html).toContain('two drafts are waiting to be copied or discarded');
    expect(html).toContain('2 things are not saved');
  });

  it('calls the arrangement the window’s own, because no repository holds it', () => {
    const html = draw([{ registration: null, reason: 'the ork service is not connected' }]);
    expect(html).toContain('this window');
    expect(html).toContain('the ork service is not connected');
  });

  it('offers Retry and an explicit Quit and discard', () => {
    const html = draw([{ registration: 'reg-a', reason: 'one draft is still unsaved' }]);
    expect(html).toContain('Retry');
    expect(html).toContain('Quit and discard');
  });

  it('says plainly that discarding drops the text and keeps what was saved', () => {
    // The one button here that destroys work. A reader pressing it has to know
    // both halves: what goes, and what does not.
    const html = draw([{ registration: 'reg-a', reason: 'one draft is still unsaved' }]);
    expect(html).toContain('The text listed above is dropped');
    expect(html).toContain('everything already saved stays saved');
  });

  it('says a retry is working, and cannot be pressed twice', () => {
    const html = draw([{ registration: 'reg-a', reason: 'one draft is still unsaved' }], true);
    expect(html).toContain('saving…');
    expect(html).toContain('disabled');
    // Quit and discard stays live: a reader whose daemon is wedged must not be
    // trapped behind a Retry that will never come back.
    expect(html).toContain('Quit and discard');
  });

  it('never claims the window is quitting', () => {
    const html = draw([{ registration: 'reg-a', reason: 'one draft is still unsaved' }]);
    expect(html).toContain('not quitting');
    expect(html).toContain('the window stayed open');
  });
});
