// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../src/App";
import { useAppStore } from "../src/store";
import type { HostTransport } from "../src/transport";

it.each(["web", "desktop"] as const)("opens the bundled example in %s without granting script trust or probing TIA", async (mode) => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  const preference = "deifinu:preflight-completed";
  const stored = localStorage.getItem(preference);
  const startingUrl = window.location.href;
  localStorage.setItem(preference, "1");
  const methods: string[] = [];
  const transport: HostTransport = {
    mode,
    request: <T,>(method: string) => {
      methods.push(method);
      if (method === "host.doctor") return Promise.resolve({ checks: [] } as T);
      if (method === "host.tia.status") return Promise.resolve({ attachment: "disconnected", revision: 0 } as T);
      if (method === "host.faceplates.registry") return Promise.resolve({ registry: null, notice: null } as T);
      return Promise.reject(new Error(`Unexpected request ${method}`));
    },
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<App transport={transport} />));
    const example = [...container.querySelectorAll("button")].find(
      (button) => button.textContent?.trim() === "Open example",
    );
    expect(example).toBeDefined();
    example!.click();

    await vi.waitFor(() => expect(useAppStore.getState().bundle.status).toBe("ready"));
    const bundle = useAppStore.getState().bundle;
    if (bundle.status !== "ready") throw new Error("Example bundle was not ready");
    expect(bundle).not.toHaveProperty("desktopProduced");
    expect(methods.every((method) =>
      ["host.doctor", "host.tia.status", "host.faceplates.registry"].includes(method),
    )).toBe(true);
    if (mode === "web") expect(methods).toEqual([]);
  } finally {
    root.unmount();
    container.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
    window.history.replaceState(null, "", startingUrl);
    if (stored === null) localStorage.removeItem(preference);
    else localStorage.setItem(preference, stored);
  }
});
