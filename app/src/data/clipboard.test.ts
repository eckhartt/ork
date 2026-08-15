import { describe, expect, it, vi } from 'vitest';
import { copyText } from './clipboard.js';

/**
 * Copying, and the fallback that exists because the chassis is a WKWebView.
 *
 * The async clipboard API is the path that works in the dev browser and may or
 * may not work in the packaged app; `execCommand` is the one that works from a
 * user gesture with no permission at all. Both are injectable here so the
 * second is reachable without a DOM.
 */

/** A `document` as small as `copyByExecCommand` actually uses. */
function fakeDom(copies: boolean, log: string[] = []) {
  const body = { appendChild: () => {} };
  return {
    body,
    createElement: () => ({
      value: '',
      style: {} as Record<string, string>,
      setAttribute: () => {},
      select() {
        log.push((this as { value: string }).value);
      },
      remove: () => {},
    }),
    execCommand: () => copies,
  } as unknown as Document;
}

describe('copyText', () => {
  it('uses the async clipboard when the platform allows it', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyText('a ref (01kzzhq9)', { writeText })).toBe(true);
    expect(writeText).toHaveBeenCalledExactlyOnceWith('a ref (01kzzhq9)');
  });

  it('falls back to execCommand when the webview refuses the API', async () => {
    const log: string[] = [];
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    expect(await copyText('a ref (01kzzhq9)', { writeText }, fakeDom(true, log))).toBe(true);
    // The text really went through the textarea, rather than the fallback
    // reporting success on an empty selection.
    expect(log).toEqual(['a ref (01kzzhq9)']);
  });

  it('takes the fallback when there is no clipboard object at all', async () => {
    expect(await copyText('x', undefined, fakeDom(true))).toBe(true);
  });

  it('reports refusal without throwing when neither path works', async () => {
    const writeText = vi.fn().mockRejectedValue(new Error('denied'));
    expect(await copyText('x', { writeText }, fakeDom(false))).toBe(false);
    // No DOM either — the environment these tests run in.
    expect(await copyText('x', { writeText }, undefined)).toBe(false);
    expect(await copyText('x', undefined, undefined)).toBe(false);
  });
});
