import { describe, expect, it } from 'vitest';
import { suppressionNotice, type ServiceMarker } from './serviceMarker';

/**
 * What a suppressed window tells its reader.
 *
 * The wording is worth pinning because it is the whole of what the reader gets:
 * the window has stopped trying, and the only thing that resumes it is the
 * button beside these words. "Offline" would be a lie — nothing is broken — and
 * so would silence.
 */

const marker = (over: Partial<ServiceMarker> = {}): ServiceMarker => ({
  readable: true,
  state: 'stopped',
  home: '/h',
  sequence: 3,
  kind: 'graceful',
  reason: null,
  suppressed: true,
  note: null,
  ...over,
});

describe('the notice a suppressed window shows', () => {
  it('says an ordinary stop was deliberate, and names the sequence', () => {
    const text = suppressionNotice(marker());
    expect(text).toContain('on purpose');
    expect(text).toContain('#3');
    expect(text).toContain('until you reconnect');
  });

  it('says a force-stop was a force-stop', () => {
    expect(suppressionNotice(marker({ kind: 'force' }))).toContain('force-stopped');
  });

  it('gives a startup failure its reason, since that is the actionable half', () => {
    const text = suppressionNotice(
      marker({ kind: 'startup-failure', reason: 'ORK_DAEMON: EADDRINUSE' }),
    );
    expect(text).toContain('could not finish starting');
    expect(text).toContain('EADDRINUSE');
    expect(text).toContain('not be restarted automatically');
  });

  it('says so when the marker could not be read at all', () => {
    // Unreadable suppresses too — "I could not look" is not evidence that
    // nothing happened — so the reader is told which of the two it is.
    const text = suppressionNotice(
      marker({ readable: false, note: 'this build has no native service host' }),
    );
    expect(text).toContain('could not be read');
    expect(text).toContain('no native service host');
    expect(text).toContain('Reconnect');
  });
});
