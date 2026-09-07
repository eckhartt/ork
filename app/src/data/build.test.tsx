import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { BuildStamp, buildStatus, shortBuild } from './build.js';

const APP = '5ec4f7b@2026-09-07T01:50:23Z';
const OLD = '9ab12cd@2026-08-27T12:47:00Z';

describe('the build shown in the status area', () => {
  it('shows one stamp when the chassis and the daemon agree', () => {
    const status = buildStatus(APP, APP);
    expect(status.label).toBe('5ec4f7b@…');
    expect(status.mismatch).toBe(false);
    expect(status.detail).toBe(APP);
  });

  it('names both sides and the fix when they differ', () => {
    const status = buildStatus(APP, OLD);
    expect(status.label).toBe('daemon 9ab12cd@… · app 5ec4f7b@…  restart to update');
    expect(status.mismatch).toBe(true);
    // Nothing is truncated away: the full stamps are what a bug report quotes.
    expect(status.detail).toContain(APP);
    expect(status.detail).toContain(OLD);
  });

  it('stands on one stamp where there is only one', () => {
    // Browser dev has no chassis; a page before its hello has no daemon.
    expect(buildStatus(null, OLD).label).toBe('9ab12cd@…');
    expect(buildStatus(APP, null).label).toBe('5ec4f7b@…');
  });

  it('says nothing at all before either side has spoken', () => {
    expect(buildStatus(null, null)).toEqual({ label: null, detail: null, mismatch: false });
  });

  it('leaves a stamp with no timestamp alone', () => {
    expect(shortBuild('dev')).toBe('dev');
    expect(buildStatus('dev', 'dev').label).toBe('dev');
  });
});

/** The same states as markup, the way the offline banner is pinned next door. */
const stamp = (chassis: string | null, daemon: string | null): string =>
  renderToStaticMarkup(createElement(BuildStamp, { chassis, daemon }));

describe('the stamp, drawn', () => {
  it('renders one stamp when the builds are equal', () => {
    const out = stamp(APP, APP);
    expect(out).toContain('5ec4f7b@');
    expect(out).not.toContain('daemon');
    expect(out).toContain(`title="${APP}"`);
  });

  it('renders the two-stamp form, in the danger colour, when they are not', () => {
    const out = stamp(APP, OLD);
    expect(out).toContain('daemon 9ab12cd@');
    expect(out).toContain('app 5ec4f7b@');
    expect(out).toContain('restart to update');
    expect(out).toContain('var(--color-danger)');
  });

  it('draws nothing before either side has spoken', () => {
    expect(stamp(null, null)).toBe('');
  });
});
