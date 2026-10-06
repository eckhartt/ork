import { describe, expect, it } from 'vitest';
import { publicationLine } from './statusText.js';

describe('the publication line', () => {
  const facts = (over: Record<string, unknown> = {}) => ({
    key: 'k',
    at: 0,
    source: 'status' as const,
    acceptedRevision: 'a'.repeat(40),
    publication: { state: 'published', publishedRevision: 'a'.repeat(40) },
    recovery: { state: 'covered' },
    error: null,
    refreshError: null,
    ...over,
  });

  it('keeps accepted, published and recoverable as three facts', () => {
    expect(publicationLine(facts())).toEqual({ text: 'accepted aaaaaaaaaa · published aaaaaaaaaa published · recoverable covered', tone: 'quiet' });
  });

  it('marks a publication failure, a stale reading and an unread status differently', () => {
    expect(publicationLine(facts({ publication: { state: 'retrying', reason: 'transport', publishedRevision: null } })).tone).toBe('danger');
    expect(publicationLine(facts({ refreshError: 'offline' })).text).toMatch(/last known; not refreshed: offline$/);
    expect(publicationLine(undefined).text).toBe('publication status not read yet');
    expect(publicationLine(facts({ error: 'not served' })).text).toBe('publication status unavailable — not served');
  });
});
