import { describe, expect, it } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BuildManifest } from '@ork/core/types';

import { BuildStamp, buildStatus, shortBuild } from './build.js';
import { appBuild } from './buildManifest.js';

/**
 * Three artifacts meet on this page and all three name a build: the page, the
 * chassis, and the daemon. In a coherent install they carry one manifest;
 * anything else is two builds on one machine, which the daemon has already
 * refused by the time this is drawn.
 */

const manifest = (id: string, label: string): BuildManifest => ({
  id,
  revision: label.slice(0, label.indexOf('@')),
  digest: 'd41d8cd9',
  builtAt: label.slice(label.indexOf('@') + 1),
  label,
});

const APP = manifest('0b3d8f1e-2c4a-4d6b-9f10-7a5c3e8d2b41', '5ec4f7b@2026-09-07T01:50:23Z');
const OLD = manifest('11111111-2222-4333-8444-555555555555', '9ab12cd@2026-08-27T12:47:00Z');

describe('the build shown in the status area', () => {
  it('shows one build when every party agrees', () => {
    const status = buildStatus(APP.id, APP, APP);
    expect(status.label).toBe('5ec4f7b@…');
    expect(status.mismatch).toBe(false);
    expect(status.detail).toBe(APP.label);
  });

  it('names every side and the fix when they differ', () => {
    const status = buildStatus(APP.id, OLD, APP);
    // The daemon first: it is the one that has to be restarted.
    expect(status.label).toMatch(/^daemon 9ab12cd@…/);
    expect(status.label).toContain('app 5ec4f7b@…');
    expect(status.label).toContain('restart to update');
    expect(status.mismatch).toBe(true);
    // Nothing is truncated away: the full builds are what a bug report quotes.
    expect(status.detail).toContain(APP.label);
    expect(status.detail).toContain(OLD.label);
  });

  it('catches a chassis that disagrees with the page it loaded', () => {
    // Both of the app's own halves come from one bundle, so this can only
    // happen if a page was served by one installation into another's chassis.
    const status = buildStatus(OLD.id, APP, APP);
    expect(status.mismatch).toBe(true);
    expect(status.label).toContain('chassis');
  });

  it('stands on what has spoken when the daemon has not', () => {
    // A page before its hello, and browser dev, which has no chassis.
    expect(buildStatus(APP.id, null, APP).mismatch).toBe(false);
    expect(buildStatus(null, null, APP).label).toBe('5ec4f7b@…');
  });

  it('always names its own build, because the page always knows it', () => {
    // There is no "nothing has spoken" state any more: the page reads its own
    // manifest at import, so a status line with nothing in it would mean the
    // build injection failed rather than that nobody had answered.
    expect(buildStatus(null, null).label).not.toBe('');
    expect(buildStatus(null, null).label).toBe(shortBuild(appBuild.label));
  });

  it('shortens a bare ID to its first group, having no revision to show', () => {
    expect(shortBuild(APP.label)).toBe('5ec4f7b@…');
    expect(shortBuild(APP.id)).toBe('0b3d8f1e…');
    expect(shortBuild('unknown')).toBe('unknown');
  });
});

/** The same states as markup, the way the offline banner is pinned next door. */
const stamp = (chassis: string | null, daemon: BuildManifest | null): string =>
  renderToStaticMarkup(createElement(BuildStamp, { chassis, daemon, app: APP }));

describe('the stamp, drawn', () => {
  it('renders one build when they are equal', () => {
    const out = stamp(APP.id, APP);
    expect(out).toContain('5ec4f7b@');
    expect(out).not.toContain('daemon');
    expect(out).toContain(`title="${APP.label}"`);
  });

  it('renders the many-build form, in the danger colour, when they are not', () => {
    const out = stamp(APP.id, OLD);
    expect(out).toContain('daemon 9ab12cd@');
    expect(out).toContain('app 5ec4f7b@');
    expect(out).toContain('restart to update');
    expect(out).toContain('var(--color-danger)');
  });

  it('draws its own build before anyone else has spoken', () => {
    const out = stamp(null, null);
    expect(out).toContain('5ec4f7b@');
  });
});
