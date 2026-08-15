import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InitOffer, OfferPanel } from './InitOffer.js';
import type { Offer } from './offer.js';
import type { LaunchFailure } from './launchState.js';

/**
 * Both sides of a create, as markup and without a chassis: what the offer
 * looks like waiting to be taken, while it is being taken, and after the
 * chassis has said it will not take it.
 */

const noop = () => {};

const panel = (offer: Offer): string =>
  renderToStaticMarkup(
    createElement(OfferPanel, { lead: '/work/fresh has no graph yet.', offer, onCreate: noop, onCancel: noop }),
  );

/** The attributes of the button labelled `label`, its class list dropped:
 *  `disabled:opacity-40` is a Tailwind variant, and what these ask about is
 *  the attribute of the same name. */
const button = (html: string, label: string): string => {
  const at = html.indexOf(`>${label}<`);
  expect(at, `no button labelled ${label}`).toBeGreaterThan(-1);
  return html.slice(html.lastIndexOf('<button', at), at).replace(/class="[^"]*"/, '');
};

describe('OfferPanel', () => {
  it('offers to create the graph, and to say no', () => {
    const html = panel({ busy: false, refusal: null });
    expect(html).toContain('/work/fresh has no graph yet.');
    expect(button(html, 'Create graph')).not.toContain('disabled');
    expect(button(html, 'Cancel')).not.toContain('disabled');
  });

  it('says what creating a graph does to the repo', () => {
    // The one thing a user hesitates over: this writes a branch, not a
    // working tree.
    expect(panel({ busy: false, refusal: null })).toContain('leaves your working tree alone');
  });

  it('stands both buttons down while the create is in flight', () => {
    const html = panel({ busy: true, refusal: null });
    expect(button(html, 'Create graph')).toContain('disabled');
    expect(button(html, 'Cancel')).toContain('disabled');
  });

  it('says why the chassis would not start, and offers again', () => {
    const html = panel({ busy: false, refusal: 'another open is in flight' });
    expect(html).toContain('another open is in flight');
    expect(button(html, 'Create graph')).not.toContain('disabled');
  });
});

describe('InitOffer', () => {
  it('draws the offer for the failure it is given', () => {
    const failure: LaunchFailure = {
      state: 'failed',
      path: '/work/fresh',
      code: 'ORK_NOT_INITIALIZED',
      message: "no 'orchestrator' branch found",
      source: 'user',
    };
    const html = renderToStaticMarkup(
      createElement(InitOffer, { failure, lead: 'ork started in /work/fresh, which has no graph yet.' }),
    );
    expect(html).toContain('ork started in /work/fresh');
    expect(html).toContain('Create graph');
    // The offer answers the failure rather than reporting it.
    expect(html).not.toContain('ORK_NOT_INITIALIZED');
  });
});
