// @vitest-environment jsdom
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { SystemCheck } from "../src/components/SystemCheck";
import type { HostMode, HostTransport } from "../src/transport";

function renderDiagnostics(
  mode: HostMode,
  reply: (...args: Parameters<HostTransport["request"]>) => Promise<unknown>,
) {
  const request = vi.fn(reply);
  const transport: HostTransport = {
    mode,
    request: <T,>(...args: Parameters<HostTransport["request"]>) =>
      request(...args) as Promise<T>,
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(<SystemCheck state={{ status: "loading" }} transport={transport} />));
  const button = (label: string) => [...container.querySelectorAll("button")]
    .find((candidate) => candidate.textContent?.trim() === label);
  return {
    request, container, button,
    click(label: string) {
      const target = button(label);
      if (!target) throw new Error(`Missing button: ${label}`);
      flushSync(() => target.click());
    },
    close() {
      root.unmount();
      container.remove();
    },
  };
}

describe("System check diagnostics", () => {
  it("keeps diagnostics actions and requests out of web-only mode", () => {
    const view = renderDiagnostics("web", () => Promise.reject(new Error("Unexpected request")));
    try {
      expect(view.button("Copy diagnostics")).toBeUndefined();
      expect(view.button("Report a problem")).toBeUndefined();
      expect(view.request).not.toHaveBeenCalled();
    } finally { view.close(); }
  });

  it.each([false, "true"])("keeps issue reporting hidden with capability %s", async (reportingEnabled) => {
    const view = renderDiagnostics("desktop", (method) => Promise.resolve(
      method === "diagnostics.options" ? { reportingEnabled } : { status: "copied" },
    ));
    try {
      await vi.waitFor(() => expect(view.request).toHaveBeenCalledWith("diagnostics.options"));
      view.click("Copy diagnostics");
      await vi.waitFor(() => expect(view.container.textContent).toContain("Diagnostics copied."));
      expect(view.button("Report a problem")).toBeUndefined();
      expect(view.request.mock.calls).toEqual([["diagnostics.options"], ["diagnostics.copy"]]);
    } finally { view.close(); }
  });

  it("waits for native review and offers a separate Copy action when the draft cannot open", async () => {
    let finishReview: (value: unknown) => void = () => undefined;
    const review = new Promise<unknown>((resolve) => { finishReview = resolve; });
    const view = renderDiagnostics("desktop", (method) => {
      if (method === "diagnostics.options") return Promise.resolve({ reportingEnabled: true });
      if (method === "diagnostics.report") return review;
      return Promise.resolve({ status: "copied" });
    });
    try {
      await vi.waitFor(() => expect(view.button("Report a problem")).toBeDefined());
      view.click("Report a problem");
      expect(view.request).toHaveBeenLastCalledWith("diagnostics.report", undefined, { timeoutMs: null });
      expect(view.button("Report a problem")?.disabled).toBe(true);
      expect(view.button("Copy diagnostics")?.disabled).toBe(true);
      finishReview({ status: "copySuggested" });
      await vi.waitFor(() => expect(view.container.textContent).toContain("Use Copy diagnostics to copy the report."));
      expect(view.request).not.toHaveBeenCalledWith("diagnostics.copy");
      view.click("Copy diagnostics");
      expect(view.request).toHaveBeenLastCalledWith("diagnostics.copy");
      await vi.waitFor(() => expect(view.container.textContent).toContain("Diagnostics copied."));
    } finally { view.close(); }
  });

  it.each([
    ["cancelled", "Problem report cancelled."],
    ["opened", "GitHub issue draft opened in your browser."],
  ])("announces the %s result without any further action", async (status, notice) => {
    const view = renderDiagnostics("desktop", (method) => Promise.resolve(
      method === "diagnostics.options" ? { reportingEnabled: true } : { status },
    ));
    try {
      await vi.waitFor(() => expect(view.button("Report a problem")).toBeDefined());
      view.click("Report a problem");
      await vi.waitFor(() => expect(view.container.textContent).toContain(notice));
      expect(view.request).toHaveBeenCalledTimes(2);
    } finally { view.close(); }
  });

  it("shows a generic copy failure without revealing details from the bridge", async () => {
    const syntheticDetail = "Synthetic account and secret in C:/Private";
    const view = renderDiagnostics("desktop", (method) => method === "diagnostics.options"
      ? Promise.resolve({ reportingEnabled: false })
      : Promise.reject(new Error(syntheticDetail)));
    try {
      view.click("Copy diagnostics");
      await vi.waitFor(() => expect(view.container.textContent).toContain("Could not copy diagnostics. Try again."));
      expect(view.container.textContent).not.toContain(syntheticDetail);
    } finally { view.close(); }
  });
});
