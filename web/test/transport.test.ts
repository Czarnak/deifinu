import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HostError,
  WebOnlyTransport,
  WebView2Transport,
  createTransport,
  type WebViewLike,
  type WebViewMessageEvent,
} from "../src/transport";
import { buildVciSession } from "../src/transport/vciSession";
import { compileInTia } from "../src/transport/tiaLive";

/** Minimal stand-in for window.chrome.webview. */
class FakeWebView implements WebViewLike {
  readonly posted: unknown[] = [];
  private readonly listeners = new Set<(event: WebViewMessageEvent) => void>();

  postMessage(message: unknown): void {
    this.posted.push(message);
  }

  addEventListener(
    _type: "message",
    listener: (event: WebViewMessageEvent) => void,
  ): void {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: "message",
    listener: (event: WebViewMessageEvent) => void,
  ): void {
    this.listeners.delete(listener);
  }

  get listenerCount(): number {
    return this.listeners.size;
  }

  /** Simulates the host sending a message to the page. */
  emit(data: unknown): void {
    for (const listener of [...this.listeners]) listener({ data });
  }
}

function sequentialIds(): () => string {
  let next = 0;
  return () => `req-${++next}`;
}

describe("WebView2Transport", () => {
  let webview: FakeWebView;
  let transport: WebView2Transport;

  beforeEach(() => {
    webview = new FakeWebView();
    transport = new WebView2Transport(webview, { createId: sequentialIds() });
  });

  afterEach(() => {
    transport.dispose();
    vi.useRealTimers();
  });

  it("reports desktop mode", () => {
    expect(transport.mode).toBe("desktop");
  });

  it("posts a request envelope and resolves with the matching result", async () => {
    const pending = transport.request<{ appVersion: string }>("host.info");
    expect(webview.posted).toEqual([
      { id: "req-1", method: "host.info", params: null },
    ]);

    webview.emit({ id: "req-1", ok: true, result: { appVersion: "0.0.1" } });

    await expect(pending).resolves.toEqual({ appVersion: "0.0.1" });
  });

  it("delivers host notices only to the matching active subscribers", () => {
    const listener = vi.fn();
    const method = "host.tia.attachmentChanged";
    const params = { attachment: "lost", revision: 3, offlineWorkspaceId: "old" };
    const unsubscribe = transport.subscribe(method, listener);

    webview.emit({ id: "expired-request", method, params });
    webview.emit({ method: "unrecognized", params });
    webview.emit(JSON.stringify({ method, params }));
    expect(listener).toHaveBeenCalledExactlyOnceWith(params);

    unsubscribe();
    webview.emit({ method, params });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("never treats a notice with stray response fields as a reply or progress", async () => {
    const progress = vi.fn();
    const listener = vi.fn();
    const method = "host.editor.liveBatch";
    transport.subscribe(method, listener);
    const pending = transport.request("host.editor.liveLinkResult", { id: "batch" }, { onProgress: progress });
    const mixed = { method, params: { id: "batch" }, id: "req-1" };
    webview.emit({ ...mixed, progress: { done: 1 } });
    webview.emit(JSON.stringify({ ...mixed, ok: true, result: "not a response" }));
    webview.emit({ id: "req-1", ok: true, result: { accepted: true } });
    await expect(pending).resolves.toEqual({ accepted: true });
    expect(progress).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps live batch listeners independent of concurrent result acknowledgements", async () => {
    vi.useFakeTimers();
    const notice = "host.editor.liveBatch";
    const reply = "host.editor.liveLinkResult";
    const first = vi.fn();
    const second = vi.fn();
    const unsubscribe = transport.subscribe(notice, first);
    transport.subscribe(notice, second);
    const batch = { id: "req-2", sessionId: "editor" };
    const next = { id: "req-1", sessionId: "editor" };
    const a = transport.request(reply, { ...batch, result: { ok: true } });
    const b = transport.request(reply, { ...next, result: { ok: false } });
    const expired = transport.request(reply, { id: "previous" }, { timeoutMs: 10 });

    webview.emit({ method: notice, params: batch });
    webview.emit({ id: "stale", ok: true, result: "ignored" });
    webview.emit({ id: "req-2", ok: true, result: { accepted: false } });
    webview.emit({ id: "req-2", ok: false, error: { code: "duplicate" } });
    await expect(b).resolves.toEqual({ accepted: false });

    unsubscribe();
    webview.emit(JSON.stringify({ method: notice, params: next }));
    expect(first).toHaveBeenCalledExactlyOnceWith(batch);
    expect(second.mock.calls).toEqual([[batch], [next]]);
    const timedOut = expect(expired).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(10);
    await timedOut;
    webview.emit({ id: "req-3", ok: true, result: "too late" });
    webview.emit({ id: "req-1", ok: true, result: { accepted: true } });
    await expect(a).resolves.toEqual({ accepted: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("passes params through", () => {
    // Never answered: dispose() rejects it after the test.
    transport.request("demo.echo", { value: 1 }).catch(() => undefined);
    expect(webview.posted).toEqual([
      { id: "req-1", method: "demo.echo", params: { value: 1 } },
    ]);
  });

  it("correlates responses that arrive out of order", async () => {
    const first = transport.request("a");
    const second = transport.request("b");

    webview.emit({ id: "req-2", ok: true, result: "second" });
    webview.emit({ id: "req-1", ok: true, result: "first" });

    await expect(first).resolves.toBe("first");
    await expect(second).resolves.toBe("second");
  });

  it("accepts responses posted as JSON strings", async () => {
    const pending = transport.request("host.info");
    webview.emit(JSON.stringify({ id: "req-1", ok: true, result: 42 }));
    await expect(pending).resolves.toBe(42);
  });

  it("rejects with the host error code and message", async () => {
    const pending = transport.request("nope");
    webview.emit({
      id: "req-1",
      ok: false,
      error: { code: "unknown_method", message: "Unknown method nope" },
    });

    const error = await pending.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostError);
    expect(error).toMatchObject({
      code: "unknown_method",
      message: "Unknown method nope",
    });
  });

  it("ignores unrelated and malformed messages", async () => {
    const pending = transport.request("host.info");
    webview.emit({ id: "other", ok: true, result: "wrong" });
    webview.emit("not json");
    webview.emit(null);
    webview.emit({ id: "req-1" });
    webview.emit({ id: "req-1", ok: true, result: "right" });
    await expect(pending).resolves.toBe("right");
  });

  it("hands progress messages of a request to its listener and keeps it pending", async () => {
    const steps: unknown[] = [];
    const pending = transport.request("host.tia.read", undefined, {
      timeoutMs: null,
      onProgress: (progress) => steps.push(progress),
    });

    webview.emit({
      id: "req-1",
      progress: { done: 0, total: 2, message: "Screen Main" },
    });
    webview.emit(
      JSON.stringify({
        id: "req-1",
        progress: { done: 1, total: null, message: null },
      }),
    );
    webview.emit({
      id: "other",
      progress: { done: 5, total: 9, message: "Not mine" },
    });
    webview.emit({ id: "req-1", progress: { done: "x" } });
    webview.emit({ id: "req-1", ok: true, result: "done" });
    webview.emit({
      id: "req-1",
      progress: { done: 2, total: 2, message: "Too late" },
    });

    await expect(pending).resolves.toBe("done");
    expect(steps).toEqual([
      { done: 0, total: 2, message: "Screen Main" },
      { done: 1, total: null, message: null },
    ]);
  });

  it("ignores progress for a request without a listener", async () => {
    const pending = transport.request("host.info");
    webview.emit({
      id: "req-1",
      progress: { done: 0, total: 1, message: "Step" },
    });
    webview.emit({ id: "req-1", ok: true, result: 1 });
    await expect(pending).resolves.toBe(1);
  });

  it("times out after 10 seconds and ignores a late response", async () => {
    vi.useFakeTimers();
    const pending = transport.request("host.doctor");
    let isSettled = false;
    const outcome = pending
      .catch((e: unknown) => e)
      .finally(() => {
        isSettled = true;
      });

    await vi.advanceTimersByTimeAsync(9_999);
    webview.emit({ id: "other", ok: true, result: null });
    expect(isSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(isSettled).toBe(true);

    const error = await outcome;
    expect(error).toBeInstanceOf(HostError);
    expect(error).toMatchObject({ code: "timeout" });
    expect((error as Error).message).toContain("host.doctor");

    expect(() =>
      webview.emit({ id: "req-1", ok: true, result: "late" }),
    ).not.toThrow();
  });

  it("clears the timer once a response arrives", async () => {
    vi.useFakeTimers();
    const pending = transport.request("host.info");
    webview.emit({ id: "req-1", ok: true, result: "done" });
    await expect(pending).resolves.toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("allows a native dialog to stay open beyond the default deadline", async () => {
    vi.useFakeTimers();
    const pending = transport.request("host.vci.pickWorkspace", undefined, {
      timeoutMs: null,
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(vi.getTimerCount()).toBe(0);
    webview.emit({ id: "req-1", ok: true, result: { workspace: null } });
    await expect(pending).resolves.toEqual({ workspace: null });
  });

  it("uses the desktop session's file sizes and reads graphics as bytes on demand", async () => {
    const pending = buildVciSession(transport, "workspace", {
      selected: ["Example"],
      excluded: [],
    });
    const graphic = "faceplates/0001/content/graphics/example.png";
    webview.emit({
      id: "req-1",
      ok: true,
      result: {
        sessionId: "session",
        entries: ["bundle.json", graphic],
        entrySizes: { [graphic]: 3 },
      },
    });
    const result = await pending;
    if (result.status !== "opened") throw new Error("Expected a desktop session");
    const [manifest, image] = result.entries;
    expect(await image?.byteLength?.()).toBe(3);
    expect(webview.posted).toHaveLength(1);

    const json = manifest?.read();
    const bytes = image?.readBytes?.();
    expect(webview.posted.slice(1)).toEqual([
      {
        id: "req-2",
        method: "host.vci.readSessionFile",
        params: { sessionId: "session", path: "bundle.json" },
      },
      {
        id: "req-3",
        method: "host.vci.readSessionFile",
        params: { sessionId: "session", path: graphic, encoding: "base64" },
      },
    ]);
    webview.emit({ id: "req-2", ok: true, result: { content: "{}" } });
    webview.emit({ id: "req-3", ok: true, result: { content: "AP+J" } });
    await expect(json).resolves.toBe("{}");
    await expect(bytes).resolves.toEqual(Uint8Array.of(0, 255, 137));
  });

  it("never replays a pending compile or delivers its late result to a replacement viewer", async () => {
    const progress = vi.fn();
    const compile = compileInTia(transport, "old", "Panel_A", true, progress);
    transport.dispose();
    await expect(compile).rejects.toMatchObject({ code: "disposed" });
    const replacement = new WebView2Transport(webview, { createId: () => "new" });
    try {
      const current = replacement.request("host.tia.status");
      webview.emit({ id: "old", progress: { done: 1 } });
      webview.emit({ id: "old", ok: true, result: { saved: true } });
      webview.emit({ id: "new", ok: true, result: { attachment: "lost" } });
      await expect(current).resolves.toEqual({ attachment: "lost" });
      expect(progress).not.toHaveBeenCalled();
      expect(webview.posted).toEqual([
        { id: "old", method: "host.tia.compile", params: { device: "Panel_A", save: true } },
        { id: "new", method: "host.tia.status", params: null },
      ]);
    } finally {
      replacement.dispose();
    }
  });

  it("dispose rejects pending requests, removes the listener and refuses new requests", async () => {
    const pending = transport.request("host.info").catch((e: unknown) => e);
    expect(webview.listenerCount).toBe(1);

    transport.dispose();

    expect(await pending).toMatchObject({ code: "disposed" });
    expect(webview.listenerCount).toBe(0);
    await expect(transport.request("host.info")).rejects.toMatchObject({
      code: "disposed",
    });
  });

  it("rejects when posting fails", async () => {
    const broken: WebViewLike = {
      postMessage: () => {
        throw new Error("bridge down");
      },
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    const t = new WebView2Transport(broken);
    await expect(t.request("host.info")).rejects.toMatchObject({
      code: "post_failed",
    });
    t.dispose();
  });
});

describe("WebOnlyTransport", () => {
  it("reports web mode and rejects host methods with a clear error", async () => {
    const transport = new WebOnlyTransport();
    expect(transport.mode).toBe("web");

    const error = await transport
      .request("host.doctor")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(HostError);
    expect(error).toMatchObject({ code: "host_unavailable" });
    expect((error as Error).message).toContain("host.doctor");
    expect((error as Error).message).toContain("desktop app");
  });
});

describe("createTransport", () => {
  it("uses WebView2 when window.chrome.webview exists", () => {
    const transport = createTransport({
      chrome: { webview: new FakeWebView() },
    });
    expect(transport).toBeInstanceOf(WebView2Transport);
    expect(transport.mode).toBe("desktop");
  });

  it.each([undefined, {}, { chrome: {} }])(
    "falls back to web mode for %j",
    (win) => {
      const transport = createTransport(win);
      expect(transport).toBeInstanceOf(WebOnlyTransport);
      expect(transport.mode).toBe("web");
    },
  );
});
