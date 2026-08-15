import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { InitOffer, OfferPanel } from './InitOffer.js';
import type { Offer } from './offer.js';
import type { LaunchFailure } from './launchState.js';

/**
 * Both sides of a create, as markup and without a chassis: what the offer
 * looks like waiting to be taken, while it is being taken, and after the
 * chassis has said it will not take it — and, for each of the two failures
 * this page can answer, what it says it is about to do.
 */

const noop = () => {};

/** Stand-in copy: what the panel says is the offer's, and is pinned below on
 *  the offers themselves. */
const WORDS = { note: 'A graph lives on its own branch.', confirm: 'Create graph' };

const panel = (offer: Offer): string =>
  renderToStaticMarkup(
    createElement(OfferPanel, {
      lead: '/work/fresh has no graph yet.',
      words: WORDS,
      offer,
      onCreate: noop,
      onCancel: noop,
    }),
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
  const failed = (code: string, path: string): LaunchFailure => ({
    state: 'failed',
    path,
    code,
    message: 'the daemon’s own words',
    source: 'user',
  });

  it('draws the offer for the failure it is given', () => {
    const html = renderToStaticMarkup(
      createElement(InitOffer, {
        failure: failed('ORK_NOT_INITIALIZED', '/work/fresh'),
        lead: 'ork started in /work/fresh, which has no graph yet.',
        createRepo: false,
      }),
    );
    expect(html).toContain('ork started in /work/fresh');
    expect(html).toContain('Create graph');
    // The one thing a user hesitates over: this writes a branch, not a
    // working tree.
    expect(html).toContain('leaves your working tree alone');
    // The offer answers the failure rather than reporting it.
    expect(html).not.toContain('ORK_NOT_INITIALIZED');
    // A repo it is already in is not a repo it offers to make.
    expect(html).not.toContain('Initialize repository');
  });

  it('names both acts for a folder that is not a repository yet', () => {
    // One press does two things, so both are on the button as well as in the
    // prose: there is no second confirmation behind it.
    const html = renderToStaticMarkup(
      createElement(InitOffer, {
        failure: failed('ORK_NO_REPO', '/work/notes'),
        lead: '/work/notes is not a git repository.',
        createRepo: true,
      }),
    );
    expect(html).toContain('/work/notes is not a git repository.');
    expect(html).toContain('creates the git repository');
    expect(html).toContain('adds the graph');
    expect(html).toContain('Initialize repository and create graph');
    expect(html).toContain('Cancel');
    expect(html).not.toContain('ORK_NO_REPO');
  });
});
