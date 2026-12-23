// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { FaceplateCaptureReview } from "../src/components/FaceplateCaptureReview";
import { VciRegistryControls } from "../src/components/VciRegistryControls";
import type { HostTransport } from "../src/transport";

const warning = {
  path: "faceplate_12.rdf", message: "Unsupported quality propagation.", containedType: "Outer_V_1_0",
  code: "rdf-tag-quality", severity: "warning",
};

it.each([
  { ...warning, code: "rdf-tag-quality", severity: "error" },
  { ...warning, code: "rdf-unknown" },
  { path: warning.path, message: warning.message },
])("blocks mixed captures with errors, unknown codes or untyped diagnostics", (issue) => {
  const hash = "ab".repeat(32);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<FaceplateCaptureReview preview={{
      reviewId: "review", inspection: {
        selectedType: null, dependencies: [], differences: [],
        review: {
          definitions: [{
            type: "Outer", version: "1.0", containedType: warning.containedType,
            contentHash: hash, candidateHashes: [hash], selectedHash: null, requiresSelection: false,
          }],
          diagnostics: [warning, issue],
        },
      },
    }} busy={false} register={vi.fn()} discard={vi.fn()} />));
    expect(container.textContent).toContain("Blocking errors");
    expect(container.textContent).toContain("Simulation warnings");
    expect(container.querySelector("button")?.disabled).toBe(true);
  } finally {
    root.unmount();
    container.remove();
  }
});

it("shows stored simulation warnings with the matching hash on registry reopen", async () => {
  const entry = {
    type: "Outer", version: "1.0", containedType: warning.containedType,
    contentHash: "cd".repeat(32), preferred: true, missingGraphics: 0,
    warnings: [warning, { ...warning, code: "rdf-authorization-restricted", message: "Restricted access." }],
  };
  const selection = {
    notice: null, registry: { registryId: "registry", name: "Synthetic", isDefault: true, canRemember: true, entries: [entry] },
  };
  const transport: HostTransport = { mode: "desktop", request: <T,>() => Promise.resolve(selection as T) };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<VciRegistryControls transport={transport} />));
    await vi.waitFor(() => expect(container.textContent).toContain("Simulation warnings · 2"));
    expect(container.textContent).toContain("Restricted access.");
    expect(container.textContent).toContain(entry.contentHash.slice(0, 12));
  } finally {
    root.unmount();
    container.remove();
  }
});

it("discards a staged capture and registers only after a separate reviewed choice", async () => {
  const registryId = "registry";
  const containedType = "Outer_V_1_0";
  const oldHash = "ab".repeat(32);
  const newHash = "cd".repeat(32);
  const reviewId = "review";
  const selection = {
    notice: null,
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
        diagnostics: [warning],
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
      import: { added: 1, existing: 0, conflicts: 1, diagnostics: [warning] },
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
    expect(container.textContent).toContain("Simulation warnings");
    expect(container.textContent).toContain(warning.message);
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
    expect(container.textContent).toContain("Simulation warnings");
    expect(container.textContent).toContain(warning.message);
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
