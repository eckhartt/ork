// Which webview are we actually in? The whole point of the spike is that the
// answer changes the verdict: numbers from Chrome mean nothing for WKWebView.

export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export async function runtimeLabel(): Promise<string> {
  if (!isTauri) return "browser (baseline only — not the real webview)";
  try {
    const { getTauriVersion } = await import("@tauri-apps/api/app");
    return `Tauri ${await getTauriVersion()}`;
  } catch {
    return "Tauri (version unavailable)";
  }
}

export function webviewHint(): string {
  const ua = navigator.userAgent;
  if (/AppleWebKit/.test(ua) && !/Chrome|Chromium/.test(ua)) return "WebKit";
  if (/Chrome|Chromium/.test(ua)) return "Chromium";
  if (/Gecko\/\d/.test(ua)) return "Gecko";
  return "unknown engine";
}
