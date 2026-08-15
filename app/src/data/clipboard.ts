/**
 * Putting text on the clipboard, from a WKWebView.
 *
 * Two callers now — the panel's id chip and the node menu's `copy ref` — so
 * this moved out of the panel's own module. It reports whether the platform
 * actually took the text, because both callers say `copied` afterwards and a
 * confirmation the clipboard refused is the one failure mode a copy control
 * has.
 *
 * The fallback is the interesting half. `navigator.clipboard.writeText` is the
 * modern path and works in the dev browser; the Tauri chassis is a WKWebView,
 * where the async clipboard API is gated on a secure context and on the
 * webview's own permissions, and a refusal arrives as a rejected promise with
 * nothing useful in it. Rather than add a Tauri clipboard plugin — a
 * dependency, a capability entry and a second code path that only exists in
 * the packaged app — the refusal falls through to `document.execCommand`,
 * which is deprecated everywhere and implemented everywhere, and which works
 * from a plain user gesture with no permission at all. Every caller here is a
 * click handler, so the gesture requirement is always met.
 */

export interface ClipboardWriter {
  writeText(text: string): Promise<void>;
}

/**
 * Copy through the async clipboard API, falling back to a hidden textarea and
 * `execCommand('copy')`. False means neither path took it, and nothing should
 * claim it did.
 *
 * Both dependencies are injectable so the fallback is testable without a DOM —
 * defaulting to the real ones means callers pass nothing.
 */
export async function copyText(
  text: string,
  clipboard: ClipboardWriter | undefined = globalThis.navigator?.clipboard,
  dom: Document | undefined = globalThis.document,
): Promise<boolean> {
  if (clipboard) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch {
      // Fall through: a WKWebView that refuses the API is exactly the case the
      // second path exists for.
    }
  }
  return copyByExecCommand(text, dom);
}

/**
 * The old way: a textarea off-screen, selected, copied, removed.
 *
 * `readonly` and a zero opacity rather than `display: none` or `hidden` —
 * a textarea the layout has removed cannot be selected, and a selection is the
 * whole mechanism. It is positioned off the top-left corner so the page never
 * scrolls to it.
 */
function copyByExecCommand(text: string, dom: Document | undefined): boolean {
  if (!dom?.body || typeof dom.execCommand !== 'function') return false;
  const field = dom.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.position = 'fixed';
  field.style.top = '-1000px';
  field.style.left = '-1000px';
  field.style.opacity = '0';
  dom.body.appendChild(field);
  try {
    field.select();
    return dom.execCommand('copy');
  } catch {
    return false;
  } finally {
    field.remove();
  }
}
