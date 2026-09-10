import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Where the quit flush is wired in (`01M21W87VB`).
 *
 * The handshake itself is two processes and a WKWebView, which this package can
 * drive none of: there is no DOM, no chassis and no daemon here. So the rules
 * that are properties of the code's *shape* are claimed against the source, the
 * same split `repos/wiring.test.ts` and `editor/wiring.test.ts` already make.
 * What the flush *decides* is `quit.test.ts`; what the chassis does with the
 * answer is `cargo test` over `window.rs`.
 */

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const BANNER = read('./QuitBanner.tsx');
const MAIN = read('../main.tsx');
const DRAFTS = read('../editor/drafts.ts');

describe('the chassis asks one page, and one page answers', () => {
  it('answers the ask by its generation, so a superseded ask resolves nothing', () => {
    expect(BANNER).toContain("listenForThisWindow<Ask>('ork:flush-drafts'");
    expect(BANNER).toContain("invoke('drafts_flushed', { generation, report })");
  });

  it('reports either way — a page that went quiet gets asked about natively', () => {
    // The chassis treats silence as "nobody confirmed this was saved" and puts
    // the question to the reader itself (`window::after_flush`). That is a
    // worse question than the one this page can ask, so it always answers.
    expect(BANNER).toMatch(/const report: Report = verdict\.ok \? 'flushed' : 'blocked';/);
    expect(BANNER).toContain(".catch(() => {})");
  });

  it('mounts the responder inside the connection and outside every gate', () => {
    // Inside, because giving the session back needs the connection. Outside the
    // launch gate, because the ask arrives whatever page is up — the welcome
    // screen included, where the answer is immediate and nothing is at stake.
    expect(MAIN).toMatch(/<OrkProvider>\s*\n\s*<QuitFlush \/>/);
  });

  it('leaves the draft store with no chassis listener of its own', () => {
    // It used to own this: a flush ask was drafts-only, because a window was
    // one repository. A quit now spans every repository *and* the arrangement,
    // so the responder lives one scope up.
    expect(DRAFTS).not.toContain('flush-drafts');
    expect(DRAFTS).not.toContain('drafts_flushed');
  });
});

describe('the two ways out of a refused quit', () => {
  it('sends Retry back through the chassis as a fresh ask', () => {
    // Never "finish the quit you stood down from": the chassis has forgotten
    // it, and a page that could finish a quit on its own would be a way to quit
    // without flushing at all.
    expect(BANNER).toContain("invoke('quit_window')");
  });

  it('discards in memory first, and only then asks to go', () => {
    expect(BANNER).toMatch(
      /discardForQuit\(\{ scopes: draftScopes, forgetDrafts, discardPendingSaves \}\);[\s\S]{0,120}invoke\('quit_discarding'\)/,
    );
  });
});
