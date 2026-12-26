import { errorMessage } from "../errorMessage";
import { strings } from "../strings";
import {
  HostError,
  type HostProgress,
  type HostRequestOptions,
  type HostResponse,
  type HostTransport,
  type WebViewLike,
  type WebViewMessageEvent,
} from "./types";

export const DEFAULT_TIMEOUT_MS = 10_000;

export interface WebView2TransportOptions {
  /** Milliseconds to wait for a response before rejecting with code `timeout`. */
  timeoutMs?: number;
  /** Request id factory; defaults to random UUIDs. */
  createId?: () => string;
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: HostError) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  onProgress: ((progress: HostProgress) => void) | undefined;
}

function defaultId(): string {
  return crypto.randomUUID();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseJson(data: unknown): unknown {
  if (typeof data !== "string") return data;
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return null;
  }
}

/** A progress message `{id, progress: {done, total, message}}`, or null for anything else. */
export function parseHostProgress(
  data: unknown,
): { id: string; progress: HostProgress } | null {
  const value = parseJson(data);
  if (
    !isRecord(value) ||
    "method" in value ||
    typeof value.id !== "string" ||
    !isRecord(value.progress)
  )
    return null;
  const { done, total, message } = value.progress;
  if (typeof done !== "number") return null;
  return {
    id: value.id,
    progress: {
      done,
      total: typeof total === "number" ? total : null,
      message: typeof message === "string" ? message : null,
    },
  };
}

/** Accepts messages posted by the host either as JSON (PostWebMessageAsJson) or as a JSON string. */
export function parseHostResponse(data: unknown): HostResponse | null {
  const value = parseJson(data);
  if (!isRecord(value) || "method" in value || typeof value.id !== "string") return null;
  if (value.ok === true)
    return { id: value.id, ok: true, result: value.result };
  if (value.ok === false) {
    const error = isRecord(value.error) ? value.error : {};
    return {
      id: value.id,
      ok: false,
      error: {
        code: typeof error.code === "string" ? error.code : "internal_error",
        message:
          typeof error.message === "string"
            ? error.message
            : strings.host.errorWithoutDetails,
      },
    };
  }
  return null;
}

/** Host transport for the Deifinu desktop app: WebView2 web messages correlated by request id. */
export class WebView2Transport implements HostTransport {
  readonly mode = "desktop" as const;
  private readonly pending = new Map<string, Pending>();
  private readonly subscribers = new Map<string, Set<(params: unknown) => void>>();
  private readonly timeoutMs: number;
  private readonly createId: () => string;
  private disposed = false;

  constructor(
    private readonly webview: WebViewLike,
    options: WebView2TransportOptions = {},
  ) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.createId = options.createId ?? defaultId;
    this.webview.addEventListener("message", this.onMessage);
  }

  request<T>(
    method: string,
    params?: unknown,
    options?: HostRequestOptions,
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new HostError("disposed", strings.host.closed));
    }
    const id = options?.requestId ?? this.createId();
    if (this.pending.has(id)) {
      return Promise.reject(new HostError("invalid_request", "A desktop request already uses this ID."));
    }
    const timeoutMs =
      options?.timeoutMs === null
        ? null
        : (options?.timeoutMs ?? this.timeoutMs);
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? undefined
          : setTimeout(() => {
              this.pending.delete(id);
              reject(
                new HostError(
                  "timeout",
                  strings.host.timeout(method, timeoutMs / 1000),
                ),
              );
            }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
        onProgress: options?.onProgress,
      });
      try {
        this.webview.postMessage({ id, method, params: params ?? null });
      } catch (error: unknown) {
        const message = strings.host.postFailed(method, errorMessage(error));
        this.settle(id)?.reject(new HostError("post_failed", message));
      }
    });
  }

  subscribe(method: string, listener: (params: unknown) => void): () => void {
    if (this.disposed) return () => undefined;
    const listeners = this.subscribers.get(method) ?? new Set<(params: unknown) => void>();
    listeners.add(listener);
    this.subscribers.set(method, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.subscribers.get(method) === listeners) {
        this.subscribers.delete(method);
      }
    };
  }

  /** Stops listening and rejects every request still waiting for an answer. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.webview.removeEventListener("message", this.onMessage);
    this.subscribers.clear();
    for (const id of [...this.pending.keys()]) {
      this.settle(id)?.reject(
        new HostError("disposed", strings.host.closedWhileWaiting),
      );
    }
  }

  private settle(id: string): Pending | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    clearTimeout(entry.timer);
    this.pending.delete(id);
    return entry;
  }

  private readonly onMessage = (event: WebViewMessageEvent): void => {
    const step = parseHostProgress(event.data);
    if (step) {
      this.pending.get(step.id)?.onProgress?.(step.progress);
      return;
    }
    const response = parseHostResponse(event.data);
    if (!response) {
      const notice = parseJson(event.data);
      if (isRecord(notice) && !("id" in notice) && typeof notice.method === "string") {
        for (const listener of this.subscribers.get(notice.method) ?? []) {
          listener(notice.params);
        }
      }
      return;
    }
    const entry = this.settle(response.id);
    if (!entry) return;
    if (response.ok) entry.resolve(response.result);
    else
      entry.reject(new HostError(response.error.code, response.error.message));
  };
}
