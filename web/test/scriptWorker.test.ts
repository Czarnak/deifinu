import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ScriptWorker, ScriptWorkerTimeoutError, type ScriptInvocationReport, type ScriptSliceOrigin,
} from "../src/scripts/scriptWorker";
import { scriptWorkerFatalErrorId, type ScriptWorkerRequest } from "../src/scripts/scriptWorkerProtocol";

vi.mock("../src/scripts/scriptWorkerBootstrap?worker&inline", () => ({
  default: class extends EventTarget {
    readonly postMessage = vi.fn();
    readonly terminate = vi.fn();
  },
}));

class FakePort extends EventTarget {
  readonly postMessage = vi.fn<(request: ScriptWorkerRequest) => void>();
  readonly start = vi.fn();
  readonly close = vi.fn();

  reply(data: unknown): void {
    this.dispatchEvent(new MessageEvent("message", { data }));
  }

  requestId(): number {
    const request = this.postMessage.mock.lastCall?.[0];
    if (!request) throw new Error("The worker has no posted request.");
    return request.id;
  }
}

const frame = {
  contextId: "screen",
  moduleId: "demo",
  exportName: "Loaded",
  scope: "",
  targetId: "item",
  placementId: "placement",
};
const timerOrigin = { ...frame, id: 2, runId: 1, kind: "timer", source: "timer" } satisfies ScriptSliceOrigin;
const completed: ScriptInvocationReport = {
  ok: true, value: "completed", effects: { reads: [], writes: [], traces: [], problems: [] },
};

describe("ScriptWorker", () => {
  let worker: ScriptWorker | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    vi.stubGlobal("window", globalThis);
  });

  afterEach(() => {
    worker?.terminate();
    worker = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function fixture() {
    const port = new FakePort();
    vi.stubGlobal("MessageChannel", class {
      readonly port1 = port;
      readonly port2 = new FakePort();
    });
    const onBegin = vi.fn();
    const onBackgroundReport = vi.fn();
    const onStopped = vi.fn();
    worker = new ScriptWorker({ onBegin, onBackgroundReport, onStopped });
    return { worker, port, onBegin, onBackgroundReport, onStopped };
  }

  it("stops an active slice at 2,000 ms and not at 1,900 ms", () => {
    const { port, onStopped } = fixture();
    port.reply({ kind: "slice-begin", origin: timerOrigin });

    vi.advanceTimersByTime(1_900);
    expect(onStopped).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(expect.any(ScriptWorkerTimeoutError), timerOrigin);
  });

  it("resets the watchdog baseline after a late tick", () => {
    const { port, onStopped } = fixture();
    const timerNow = performance.now.bind(performance);
    let suspendedFor = 0;
    vi.spyOn(performance, "now").mockImplementation(() => timerNow() + suspendedFor);
    port.reply({ kind: "slice-begin", origin: timerOrigin });

    vi.advanceTimersByTime(1_900);
    // Let the clock jump independently of the scheduled callbacks, like a suspended window.
    suspendedFor = 500;
    vi.advanceTimersByTime(100);
    vi.advanceTimersByTime(1_900);
    expect(onStopped).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(expect.any(ScriptWorkerTimeoutError), timerOrigin);
  });

  it("attributes a fatal reply to the active slice even when its ID matches a pending request", async () => {
    const { worker: runner, port, onBackgroundReport, onStopped } = fixture();
    const initialized = runner.synchronize({});
    port.reply({ kind: "result", id: port.requestId(), value: undefined });
    await initialized;

    const request = runner.synchronize({});
    const origin = { ...timerOrigin, id: port.requestId() };
    const rejected = expect(request).rejects.toThrow("Commit failed");
    port.reply({ kind: "slice-begin", origin });
    port.reply({ kind: "error", id: scriptWorkerFatalErrorId, message: "Commit failed" });
    port.reply({ kind: "slice-done", id: origin.id, report: completed });

    await rejected;
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(expect.any(Error), origin);
    expect(onBackgroundReport).not.toHaveBeenCalled();
  });

  it("refuses mismatched and stale slice-begin and slice-done messages", async () => {
    const { worker: runner, port, onBegin, onBackgroundReport } = fixture();
    const result = runner.invokeScript({ ...frame, kind: "screen" });
    // A failed assertion may leave the request pending until the worker is torn down.
    void result.catch(() => undefined);
    const origin = { ...frame, id: 3, kind: "invoke", source: "script", requestId: port.requestId() } as const;
    const wrongReport = { ...completed, value: "wrong report" };

    port.reply({ kind: "slice-done", id: origin.id, report: wrongReport });
    for (const mismatch of [
      { requestId: origin.requestId + 1 }, { contextId: "other-context" }, { moduleId: "other-module" },
      { exportName: "Other" }, { scope: "other-scope" }, { targetId: "other-item" },
      { placementId: "other-placement" }, { kind: "trigger" },
    ]) {
      port.reply({ kind: "slice-begin", origin: { ...origin, ...mismatch } });
    }
    expect(onBegin).not.toHaveBeenCalled();

    port.reply({ kind: "slice-begin", origin });
    port.reply({ kind: "slice-begin", origin: { ...timerOrigin, id: origin.id + 1 } });
    port.reply({ kind: "slice-done", id: origin.id - 1, report: wrongReport });
    port.reply({ kind: "slice-done", id: origin.id + 1, report: wrongReport });
    expect(onBegin).toHaveBeenCalledExactlyOnceWith(origin);
    port.reply({ kind: "slice-done", id: origin.id, report: completed });
    await expect(result).resolves.toEqual(completed);

    port.reply({ kind: "slice-begin", origin: timerOrigin });
    port.reply({ kind: "slice-begin", origin: { ...timerOrigin, id: origin.id } });
    port.reply({ kind: "slice-done", id: origin.id, report: wrongReport });
    expect(onBegin).toHaveBeenCalledExactlyOnceWith(origin);
    expect(onBackgroundReport).not.toHaveBeenCalled();

    const background = { ...timerOrigin, id: origin.id + 1 };
    port.reply({ kind: "slice-begin", origin: background });
    port.reply({ kind: "slice-done", id: background.id, report: completed });
    expect(onBegin).toHaveBeenNthCalledWith(2, background);
    expect(onBackgroundReport).toHaveBeenCalledExactlyOnceWith(background, completed);
  });

  it.each([
    { raisedEvents: [{ name: "Pulse", params: { Code: 17 }, parentKey: "other" }] },
    { raisedEvents: [{ name: "Pulse", params: { Code: Number.NaN } }] },
    { raisedEvents: [{ name: "Pulse", params: { Code: [[1]] } }] },
    { raisedEvents: Array.from({ length: 65 }, () => ({ name: "Pulse", params: {} })) },
  ])("rejects malformed, excessive or redirected interface events", ({ raisedEvents }) => {
    const { port, onBackgroundReport, onStopped } = fixture();
    port.reply({ kind: "slice-begin", origin: timerOrigin });
    port.reply({ kind: "slice-done", id: timerOrigin.id, report: {
      ...completed, effects: { ...completed.effects, raisedEvents },
    } });
    expect(onBackgroundReport).not.toHaveBeenCalled();
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(new Error("Script worker sent an invalid invocation result."), timerOrigin);
  });

  it.each(["pending", "settled"])("does not accept a %s trigger result from a timer", (resultState) => {
    const { port, onBackgroundReport, onStopped } = fixture();
    port.reply({ kind: "slice-begin", origin: timerOrigin });
    port.reply({ kind: "slice-done", id: timerOrigin.id, report: { ...completed, value: undefined, resultState } });
    expect(onBackgroundReport).not.toHaveBeenCalled();
    expect(onStopped).toHaveBeenCalledExactlyOnceWith(new Error("Script worker sent an invalid invocation result."), timerOrigin);
  });

  it.each([
    ["a zero slice id", { id: 0 }],
    ["an unsafe slice id", { id: Number.MAX_SAFE_INTEGER + 1 }],
    ["a non-string context id", { contextId: 5 }],
    ["a non-string module id", { moduleId: 5 }],
    ["a non-string export name", { exportName: 5 }],
    ["a non-string scope", { scope: 5 }],
    ["a non-string target id", { targetId: 5 }],
    ["an empty placement id", { placementId: "" }],
    ["an unknown kind", { kind: "unknown" }],
    ["a request id on a timer", { requestId: 1 }],
    ["no originating run id", { runId: undefined }],
    ["a non-positive originating run id", { runId: 0 }],
    ["the current slice as the originating run id", { runId: timerOrigin.id }],
    ["a script source on a timer", { source: "script" }],
    ["an unknown continuation source", { kind: "continuation", source: "unknown" }],
  ])("rejects %s without consuming a slice id", (_reason, change) => {
    const { port, onBegin, onBackgroundReport } = fixture();
    port.reply({ kind: "slice-begin", origin: { ...timerOrigin, ...change } });
    expect(onBegin).not.toHaveBeenCalled();

    port.reply({ kind: "slice-begin", origin: timerOrigin });
    port.reply({ kind: "slice-done", id: timerOrigin.id, report: completed });
    expect(onBegin).toHaveBeenCalledExactlyOnceWith(timerOrigin);
    expect(onBackgroundReport).toHaveBeenCalledExactlyOnceWith(timerOrigin, completed);
  });
});
