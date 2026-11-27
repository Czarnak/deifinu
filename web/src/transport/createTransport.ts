import type { HostTransport, HostWindow } from "./types";
import { WebOnlyTransport } from "./webOnlyTransport";
import { WebView2Transport } from "./webView2Transport";

function currentWindow(): HostWindow | undefined {
  return typeof window === "undefined"
    ? undefined
    : (window as unknown as HostWindow);
}

/** Picks the desktop (WebView2) transport when `window.chrome.webview` exists, otherwise web-only. */
export function createTransport(
  win: HostWindow | undefined = currentWindow(),
): HostTransport {
  const webview = win?.chrome?.webview;
  return webview ? new WebView2Transport(webview) : new WebOnlyTransport();
}
