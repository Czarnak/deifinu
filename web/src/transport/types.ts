/** Where the UI runs: inside the Deifinu desktop app (WebView2) or as a plain web page. */
export type HostMode = "desktop" | "web";

/** Talks to the host application. Same envelope as the worker protocol: `{id, method, params}`. */
export interface HostTransport {
  readonly mode: HostMode;
  request<T>(
    method: string,
    params?: unknown,
    options?: HostRequestOptions,
  ): Promise<T>;
  subscribe?(method: string, listener: (params: unknown) => void): () => void;
}

export interface HostRequestOptions {
  /** Supplies the envelope ID when a separate control request must address this operation. */
  requestId?: string;
  /** Use null for a request that waits for a native dialog to close. */
  timeoutMs?: number | null;
  /** Receives the host's progress messages for this request, all before its response. */
  onProgress?: (progress: HostProgress) => void;
}

/** One step of a long host request: `{id, progress}` in the worker protocol's form. */
export interface HostProgress {
  done: number;
  total: number | null;
  message: string | null;
}

export interface HostRequest {
  id: string;
  method: string;
  params: unknown;
}

export interface HostErrorBody {
  code: string;
  message: string;
}

export type HostResponse =
  | { id: string; ok: true; result: unknown }
  | { id: string; ok: false; error: HostErrorBody };

/**
 * Error codes raised by the UI side of the bridge, in addition to the host's own codes
 * (`unknown_method`, `invalid_request`, `openness_unavailable`, `internal_error`).
 */
export type ClientErrorCode =
  "timeout" | "disposed" | "post_failed" | "host_unavailable";

/** A failed host request: either reported by the host or detected by the transport. */
export class HostError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "HostError";
    this.code = code;
  }
}

export interface WebViewMessageEvent {
  data: unknown;
}

/** The part of `window.chrome.webview` (WebView2) the UI uses. */
export interface WebViewLike {
  postMessage(message: unknown): void;
  addEventListener(
    type: "message",
    listener: (event: WebViewMessageEvent) => void,
  ): void;
  removeEventListener(
    type: "message",
    listener: (event: WebViewMessageEvent) => void,
  ): void;
}

/** The part of `window` used to detect the desktop host. */
export interface HostWindow {
  chrome?: { webview?: WebViewLike };
}
