import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { OfflineBanner, OfflineNotice, refusalText } from './OfflineBanner.js';

/**
 * The offline banner as actual markup, no DOM required — the same way the
 * welcome page is pinned next door. What matters is what the banner offers
 * and what it does not: an action only where there is a chassis to act, no
 * second ask while one is in flight, and a refusal reported rather than
 * swallowed by a button that looks pressable and is not.
 */

const notice = (props: Parameters<typeof OfflineNotice>[0]): string =>
  renderToStaticMarkup(createElement(OfflineNotice, props));

const banner = (error: string | null = null): string =>
  renderToStaticMarkup(createElement(OfflineBanner, { error }));

/** The attribute, not the `disabled:` variant the button is styled with. */
const DISABLED = 'disabled=""';

describe('OfflineNotice', () => {
  it('reports the connection’s own reason where it has one', () => {
    const out = notice({ error: 'no daemon endpoint' });
    expect(out).toContain('daemon offline');
    expect(out).toContain('no daemon endpoint');
  });

  it('says what the graph underneath is when a socket just dropped', () => {
    // `onOffline(null)` — no reason to give, and the reader still needs to
    // know the cards below are the last thing the daemon sent.
    expect(notice({ error: null })).toContain('last graph it sent');
  });

  it('offers the relaunch when there is a chassis to ask', () => {
    const out = notice({ error: null, onRelaunch: () => {} });
    expect(out).toContain('Relaunch daemon');
    expect(out).not.toContain(DISABLED);
  });

  it('offers nothing to press when there is not', () => {
    const out = notice({ error: null, onRelaunch: null });
    expect(out).not.toContain('<button');
    expect(out).toContain('daemon offline');
  });

  it('disables the relaunch while an open is in flight', () => {
    // The chassis refuses a second open as busy; the button says so before
    // the ask rather than after it.
    const out = notice({ error: null, onRelaunch: () => {}, pending: true });
    expect(out).toContain('Relaunch daemon');
    expect(out).toContain(DISABLED);
  });

  it('reports a refused relaunch rather than a button that did nothing', () => {
    const out = notice({
      error: null,
      onRelaunch: () => {},
      refusal: 'another open is in flight',
    });
    expect(out).toContain('another open is in flight');
  });
});

describe('OfflineBanner', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers the relaunch under the chassis', () => {
    vi.stubGlobal('window', { __TAURI_INTERNALS__: {} });
    const out = banner();
    expect(out).toContain('Relaunch daemon');
    expect(out).not.toContain(DISABLED);
  });

  it('offers it nowhere else — browser dev has no daemon of its own', () => {
    vi.stubGlobal('window', {});
    const out = banner('no daemon endpoint');
    expect(out).not.toContain('Relaunch');
    expect(out).not.toContain('<button');
    // Still says the connection is down; only the action is missing.
    expect(out).toContain('no daemon endpoint');
  });
});

describe('refusalText', () => {
  it('carries the chassis’s own words — a command rejects with a string', () => {
    expect(refusalText('another open is in flight')).toBe('another open is in flight');
  });

  it('takes an Error’s message where one arrives instead', () => {
    expect(refusalText(new Error('no repo to relaunch'))).toBe('no repo to relaunch');
  });

  it('says something sayable for a refusal with no words at all', () => {
    expect(refusalText(undefined)).toContain('refused');
    expect(refusalText({})).toContain('refused');
  });
});

/**
 * The banner when the service was stopped on purpose. It is a different thing
 * from "the daemon dropped": nothing is broken, nothing is being retried, and
 * the button is the one action that resumes it (specification `01M21RJYQP`,
 * decision 2 — only Reconnect clears the suppression).
 */
describe('an intentional stop', () => {
  it('says the service is stopped rather than offline, and offers Reconnect', () => {
    const out = notice({
      error: null,
      stopped: 'the ork service was stopped on purpose (intentional stop #2)',
      onRelaunch: () => {},
    });
    expect(out).toContain('service stopped');
    expect(out).not.toContain('daemon offline');
    expect(out).toContain('intentional stop #2');
    expect(out).toContain('Reconnect');
    expect(out).not.toContain('Relaunch daemon');
  });

  it('shows the marker’s words in place of the dropped-socket line', () => {
    const out = notice({ error: 'the connection dropped', stopped: 'stopped on purpose' });
    expect(out).toContain('stopped on purpose');
    expect(out).not.toContain('the connection dropped');
  });

  it('offers Reconnect with no chassis, because the connection owns that action', () => {
    // Browser dev has no `relaunch_daemon` to call and still has a socket loop
    // to resume, so the suppressed banner is the one case that offers a button
    // without a chassis behind it.
    vi.stubGlobal('window', {});
    const out = renderToStaticMarkup(
      createElement(OfflineBanner, { error: null, stopped: 'stopped on purpose', onReconnect: () => {} }),
    );
    expect(out).toContain('Reconnect');
  });
});
