import { describe, expect, it } from 'vitest';
import { parseNodeHistory } from '../src/git.js';

describe('parseNodeHistory', () => {
  it('splits sha, date and subject', () => {
    const entries = parseNodeHistory(
      'a1b2c3d 2026-08-12 node: body 01KZT66XFX\n' + 'deadbee 2026-08-11 node: create 01KZT66XFX cli-surface',
    );
    expect(entries).toEqual([
      { sha: 'a1b2c3d', date: '2026-08-12', subject: 'node: body 01KZT66XFX' },
      { sha: 'deadbee', date: '2026-08-11', subject: 'node: create 01KZT66XFX cli-surface' },
    ]);
  });

  it('keeps spaces and arrows inside the subject', () => {
    const [entry] = parseNodeHistory('a1b2c3d 2026-08-12 node: status 01KZT66XFX → done');
    expect(entry?.subject).toBe('node: status 01KZT66XFX → done');
  });

  it('is empty for no history and skips blank lines', () => {
    expect(parseNodeHistory('')).toEqual([]);
    expect(parseNodeHistory('\n\n')).toEqual([]);
  });

  it('tolerates an empty subject', () => {
    expect(parseNodeHistory('a1b2c3d 2026-08-12')).toEqual([
      { sha: 'a1b2c3d', date: '2026-08-12', subject: '' },
    ]);
  });
});
