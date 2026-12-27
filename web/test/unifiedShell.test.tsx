// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { useAppStore } from "../src/store";
import type { HostMode, HostTransport } from "../src/transport";

const preflightKey = "deifinu:preflight-completed";

function createTransport(mode: HostMode): HostTransport {
  return {
    mode,
    request: <T,>(method: string) => {
      if (method === "host.doctor") return Promise.resolve({ checks: [] } as T);
      if (method === "host.tia.status") return Promise.resolve({ attachment: "disconnected", revision: 0, offlineWorkspaceId: null } as T);
      if (method === "host.faceplates.registry") return Promise.resolve({ registry: null, notice: null } as T);
      if (method === "host.editor.dirty") return Promise.resolve({} as T);
      return Promise.reject(new Error(`Unexpected request ${method}`));
    },
  };
}

function mountApp(mode: HostMode) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  flushSync(() => root.render(<App transport={createTransport(mode)} />));
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
  return {
    container,
    button,
    rail(label: string) {
      return container.querySelector<HTMLButtonElement>(`.activity-rail button[aria-label="${label}"]`);
    },
    dispose() {
      root.unmount();
      container.remove();
    },
  };
}

beforeEach(() => {
  localStorage.setItem(preflightKey, "1");
  useAppStore.setState(useAppStore.getInitialState(), true);
  window.history.replaceState(null, "", window.location.pathname);
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
  window.history.replaceState(null, "", window.location.pathname);
});

describe("Unified Variant B shell", () => {
  it("renders a unified Startup Menu with no separate Screen editor button", () => {
    const view = mountApp("desktop");
    try {
      expect(view.button("Open project")).toBeTruthy();
      expect(view.button("New project")).toBeTruthy();
      expect(view.button("New project from bundle")).toBeTruthy();
      expect(view.button("Open bundle")).toBeTruthy();
      expect(view.button("Open example")).toBeTruthy();
      expect(view.button("Open VCI workspace")).toBeTruthy();
      expect(view.button("Read from TIA Portal")).toBeTruthy();
      expect(view.button("Screen editor")).toBeUndefined();
      expect(view.rail("Canvas")).toBeTruthy();
      expect(view.rail("TIA Portal & VCI")).toBeTruthy();
      expect(view.rail("Faceplate registry")).toBeTruthy();
    } finally {
      view.dispose();
    }
  });

  it("opens the slide-over Menu drawer during work and closes on Escape", () => {
    const view = mountApp("web");
    try {
      const trigger = view.container.querySelector<HTMLButtonElement>('button[aria-label="Open menu"]')!;
      flushSync(() => trigger.click());
      const drawer = view.container.querySelector('aside[aria-label="Deifinu menu"]');
      expect(drawer).toBeTruthy();
      expect(drawer?.textContent).toContain("Create & Open");
      expect(drawer?.textContent).toContain("Tools & Environment");

      flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })));
      expect(view.container.querySelector('aside[aria-label="Deifinu menu"]')).toBeNull();
    } finally {
      view.dispose();
    }
  });

  it("opens the demo example into Simulate, moves summary to Problems & Info, and promotes to Edit", async () => {
    const view = mountApp("web");
    try {
      flushSync(() => view.button("Open example")!.click());
      await vi.waitFor(() => expect(useAppStore.getState().bundle.status).toBe("ready"));

      // Canvas mode switch appears with Simulate active and Edit enabled
      const editBtn = view.button("Edit");
      const simulateBtn = view.button("Simulate");
      expect(editBtn?.disabled).toBe(false);
      expect(simulateBtn?.getAttribute("aria-pressed")).toBe("true");

      // Bundle summary is moved out of the canvas into Problems & Info rail tab
      expect(view.container.querySelector(".app-pane--canvas .bundle-summary")).toBeNull();
      flushSync(() => view.rail("Problems & Info")!.click());
      expect(view.container.querySelector(".info-pane .bundle-summary")).toBeTruthy();

      // Switch back to Canvas and promote to editable draft seamlessly
      flushSync(() => view.rail("Canvas")!.click());
      flushSync(() => view.button("Edit")!.click());
      await vi.waitFor(() => expect(view.container.querySelector(".readonly-draft-banner")).toBeTruthy());
      expect(view.container.textContent).toContain("Draft copy");
      expect(view.rail("Global scripts")?.disabled).toBe(false);
      expect(view.rail("Internal tags")?.disabled).toBe(false);
    } finally {
      view.dispose();
    }
  });

  it("keeps OpenVciWorkspace mounted when switching Activity Rail tabs on desktop", () => {
    const view = mountApp("desktop");
    try {
      expect(view.button("Open VCI workspace")).toBeTruthy();
      flushSync(() => view.rail("Faceplate registry")!.click());
      expect(view.container.querySelector(".vci-registry")).toBeTruthy();
      // OpenVciWorkspace remains in DOM inside hidden container
      expect(view.button("Open VCI workspace")?.closest("[hidden]")).toBeTruthy();
      flushSync(() => view.rail("TIA Portal & VCI")!.click());
      expect(view.button("Open VCI workspace")?.closest("[hidden]")).toBeNull();
    } finally {
      view.dispose();
    }
  });
});
