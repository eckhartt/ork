import { describe, expect, it, vi } from 'vitest';
import { createGraph, offerFor, OFFERED, type OfferState } from './offer.js';
import type { LaunchFailure } from './launchState.js';

/**
 * The offer's own state, without a chassis. What matters here is that an
 * answer never outlives the failure it answered: the page holds a decline and
 * a create in flight, and a repo that fails again after either is a fresh
 * offer.
 */

const notInitialized = (path = '/work/fresh'): LaunchFailure => ({
  state: 'failed',
  path,
  code: 'ORK_NOT_INITIALIZED',
  message: "no 'orchestrator' branch found",
  source: 'user',
});

const noRepo = (path = '/work/notes'): LaunchFailure => ({
  state: 'failed',
  path,
  code: 'ORK_NO_REPO',
  message: `not inside a git repository: ${path}`,
  source: 'user',
});

describe('offerFor', () => {
  it('offers with both buttons live before anything is asked', () => {
    expect(offerFor(notInitialized(), OFFERED)).toEqual({ busy: false, refusal: null });
  });

  it('shows nothing once the offer is declined', () => {
    const failure = notInitialized();
    expect(offerFor(failure, { phase: 'dismissed', failure })).toBeNull();
  });

  it('stands the buttons down while a create is in flight', () => {
    const failure = notInitialized();
    expect(offerFor(failure, { phase: 'creating', failure })).toEqual({
      busy: true,
      refusal: null,
    });
  });

  it('offers again, saying why, when the chassis would not take the create', () => {
    const failure = notInitialized();
    const state: OfferState = { phase: 'refused', failure, reason: 'another open is in flight' };
    expect(offerFor(failure, state)).toEqual({
      busy: false,
      refusal: 'another open is in flight',
    });
  });

  it.each([
    ['dismissed', (failure: LaunchFailure): OfferState => ({ phase: 'dismissed', failure })],
    ['creating', (failure: LaunchFailure): OfferState => ({ phase: 'creating', failure })],
    [
      'refused',
      (failure: LaunchFailure): OfferState => ({ phase: 'refused', failure, reason: 'busy' }),
    ],
  ])('offers a later failure afresh after a %s one', (_phase, state) => {
    // Every transition the chassis pushes is a fresh object, so the same repo
    // failing the same way twice is a second offer — the user asked again.
    const answered = notInitialized();
    expect(offerFor(notInitialized(), state(answered))).toEqual({ busy: false, refusal: null });
  });

  it('offers again for a second folder that turned out not to be a repository', () => {
    // Cancel, choose somewhere else, fail again: the decline was about the
    // folder the user was looking at when they gave it.
    const declined = noRepo();
    expect(offerFor(noRepo('/work/other'), { phase: 'dismissed', failure: declined })).toEqual({
      busy: false,
      refusal: null,
    });
  });
});

describe('createGraph', () => {
  it('asks the chassis to initialize the offered path', async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);

    expect(await createGraph('/work/fresh', false, invoke)).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('init_repo', {
      path: '/work/fresh',
      createRepo: false,
    });
  });

  it('carries the two-act confirmation through to the chassis', async () => {
    // The chassis creates the repository on this and nothing else: it cannot
    // see which offer the user was answering.
    const invoke = vi.fn().mockResolvedValue(undefined);

    expect(await createGraph('/work/notes', true, invoke)).toBeNull();
    expect(invoke).toHaveBeenCalledExactlyOnceWith('init_repo', {
      path: '/work/notes',
      createRepo: true,
    });
  });

  it('answers with the chassis’s own words when it will not start', async () => {
    // Commands reject with the Err string itself, not an Error.
    const invoke = vi.fn().mockRejectedValue('another open is in flight');

    expect(await createGraph('/work/fresh', false, invoke)).toBe('another open is in flight');
  });

  it('answers with the message when the rejection is an error', async () => {
    const invoke = vi.fn().mockRejectedValue(new Error('no such command'));

    expect(await createGraph('/work/fresh', false, invoke)).toBe('no such command');
  });
});
