import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OfflineBanner, OfflineNotice } from './OfflineBanner.js';

/**
 * The offline banner as actual markup, no DOM required — the same way the
 * welcome page is pinned next door. What matters is what the banner offers and
 * what it does not: one action, Reconnect, and only where the connection hands
 * one over.
 */

const notice = (props: Parameters<typeof OfflineNotice>[0]): string =>
  renderToStaticMarkup(createElement(OfflineNotice, props));

describe('OfflineNotice', () => {
  it('reports the connection’s own reason where it has one', () => {
    const out = notice({ error: 'the ork service for this home is starting' });
    expect(out).toContain('service offline');
    expect(out).toContain('the ork service for this home is starting');
  });

  it('says what the graph underneath is when a socket just dropped', () => {
    // `onOffline(null)` — no reason to give, and the reader still needs to
    // know the cards below are the last thing the service sent.
    expect(notice({ error: null })).toContain('last graph it sent');
  });

  it('offers Reconnect when the connection hands one over', () => {
    const out = notice({ error: null, onReconnect: () => {} });
    expect(out).toContain('Reconnect');
  });

  it('offers nothing to press when it does not', () => {
    const out = notice({ error: null, onReconnect: null });
    expect(out).not.toContain('<button');
    expect(out).toContain('service offline');
  });

  it('has no second button: there is no daemon of this window’s own to relaunch', () => {
    // The per-window daemon went with the cutover. An unexplained drop is
    // retried automatically on the ladder, so there is nothing a "Relaunch"
    // could add that Reconnect does not already do.
    const out = notice({ error: null, onReconnect: () => {} });
    expect(out).not.toContain('Relaunch');
    expect(out.match(/<button/g) ?? []).toHaveLength(1);
  });
});

/**
 * The banner when the service was stopped on purpose. It is a different thing
 * from "the connection dropped": nothing is broken, nothing is being retried,
 * and the button is the one action that resumes it (specification
 * `01M21RJYQP`, decision 2 — only Reconnect clears the suppression).
 */
describe('an intentional stop', () => {
  it('says the service is stopped rather than offline, and offers Reconnect', () => {
    const out = notice({
      error: null,
      stopped: 'the ork service was stopped on purpose (intentional stop #2)',
      onReconnect: () => {},
    });
    expect(out).toContain('service stopped');
    expect(out).not.toContain('service offline');
    expect(out).toContain('intentional stop #2');
    expect(out).toContain('Reconnect');
  });

  it('shows the marker’s words in place of the dropped-socket line', () => {
    const out = notice({ error: 'the connection dropped', stopped: 'stopped on purpose' });
    expect(out).toContain('stopped on purpose');
    expect(out).not.toContain('the connection dropped');
  });

  it('passes the connection’s Reconnect straight through the banner', () => {
    const out = renderToStaticMarkup(
      createElement(OfflineBanner, {
        error: null,
        stopped: 'stopped on purpose',
        onReconnect: () => {},
      }),
    );
    expect(out).toContain('Reconnect');
    expect(out).toContain('stopped on purpose');
  });

  it('draws no action at all when the connection offers none', () => {
    const out = renderToStaticMarkup(
      createElement(OfflineBanner, { error: 'dropped', stopped: null }),
    );
    expect(out).not.toContain('<button');
    expect(out).toContain('dropped');
  });
});
