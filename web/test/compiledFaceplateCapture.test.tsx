// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { VciRegistryControls } from "../src/components/VciRegistryControls";
import type { HostTransport } from "../src/transport";

it("discards a staged capture and registers only after a separate reviewed choice", async () => {
  const registryId = "registry";
  const containedType = "Outer_V_1_0";
  const oldHash = "ab".repeat(32);
  const newHash = "cd".repeat(32);
  const reviewId = "review";
  const selection = {
    notice: null,
    nativeCapture: true,
    registry: { registryId, name: "Synthetic", isDefault: false, canRemember: false, entries: [] },
  };
  const preview = {
    reviewId,
    inspection: {
      selectedType: null,
      review: {
        definitions: [{
          type: "Outer",
          version: "1.0",
          containedType,
          contentHash: newHash,
          candidateHashes: [oldHash, newHash],
          selectedHash: oldHash,
          requiresSelection: true,
        }],
        diagnostics: [],
      },
      dependencies: [],
      differences: [{
        contentHash: newHash,
        baselineHash: oldHash,
        changedSections: ["events"],
        changedGraphics: 0,
      }],
    },
  };
  const responses: Record<string, unknown> = {
    "host.faceplates.registry": selection,
    "host.faceplates.inspectCompiledCapture": { selection, preview },
    "host.faceplates.discardCompiledCapture": selection,
    "host.faceplates.registerCompiledCapture": {
      selection,
      import: { added: 1, existing: 0, conflicts: 1, diagnostics: [] },
    },
  };
  const requestSpy = vi.fn((...[method]: Parameters<HostTransport["request"]>) =>
    Object.hasOwn(responses, method)
      ? Promise.resolve(responses[method])
      : Promise.reject(new Error(`Unexpected request: ${method}`)));
  const request: HostTransport["request"] = <T,>(...args: Parameters<HostTransport["request"]>) =>
    requestSpy(...args) as Promise<T>;
  const transport: HostTransport = { mode: "desktop", request };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll("button")]
    .find((element) => element.textContent === label);
  const register = "Register reviewed capture";
  const inspect = "Review compiled faceplate capture";
  const click = (label: string) => {
    const element = button(label);
    if (!element) throw new Error(`Missing button: ${label}`);
    flushSync(() => element.click());
  };

  try {
    flushSync(() => root.render(<VciRegistryControls transport={transport} />));
    await vi.waitFor(() => expect(button(inspect)).toBeDefined());
    click(inspect);
    await vi.waitFor(() => expect(button(register)?.disabled).toBe(true));
    expect(container.textContent).toContain("Sections changed: events.");
    click("Cancel capture");
    await vi.waitFor(() => expect(button(register)).toBeUndefined());
    expect(requestSpy).toHaveBeenCalledWith(
      "host.faceplates.discardCompiledCapture", { registryId, reviewId },
    );
    expect(requestSpy.mock.calls.some(([method]) => method === "host.faceplates.registerCompiledCapture"))
      .toBe(false);

    click(inspect);
    await vi.waitFor(() => expect(button(register)?.disabled).toBe(true));
    const choice = container.querySelector("select");
    if (!choice) throw new Error("Missing conflict selection");
    flushSync(() => {
      choice.value = newHash;
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(button(register)?.disabled).toBe(false);
    click(register);
    await vi.waitFor(() => expect(container.textContent).toContain("1 added"));
    expect(requestSpy).toHaveBeenCalledWith(
      "host.faceplates.registerCompiledCapture",
      { registryId, reviewId, choices: { [containedType]: newHash } },
      { timeoutMs: null },
    );
  } finally {
    root.unmount();
    container.remove();
  }
});
