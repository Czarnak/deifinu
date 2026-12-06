// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../src/App";
import { useAppStore } from "../src/store";
import type { HostTransport } from "../src/transport";

const manifest = {
  schemaVersion: "0.1",
  name: "Synthetic previous bundle",
  createdAt: "2026-01-31T12:00:00Z",
  source: { tiaVersion: "V21", project: null, hmiDevice: null, deviceType: null },
  languages: [],
  registry: null,
  contents: { screens: [], faceplates: [], scenarios: [] },
};

it.each([
  ["selected", "idle"],
  ["canceled", "ready"],
  ["failed", "ready"],
] as const)("handles a %s workspace pick with an open generated bundle", async (outcome, status) => {
  const store = useAppStore;
  store.setState(store.getInitialState(), true);
  await store.getState().openVciBundle(Promise.resolve([
    { path: "bundle.json", read: () => Promise.resolve(JSON.stringify(manifest)) },
  ]));
  const transport: HostTransport = {
    mode: "desktop",
    request: <T,>(method: string) => {
      if (method === "host.doctor") return Promise.resolve({ checks: [] } as T);
      if (method === "host.faceplates.registry") return Promise.resolve({ registry: null, notice: null } as T);
      if (method !== "host.vci.pickWorkspace") return Promise.reject(new Error(`Unexpected request: ${method}`));
      if (outcome === "failed") return Promise.reject(new Error("The workspace could not be opened."));
      const workspace = outcome === "canceled" ? null : { workspaceId: "new", screens: [], diagnostics: [] };
      return Promise.resolve({ workspace } as T);
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    flushSync(() => root.render(<App transport={transport} />));
    const pick = container.querySelector<HTMLButtonElement>('section[aria-labelledby="vci-heading"] > button');
    if (!pick) throw new Error("Missing VCI workspace picker");
    flushSync(() => pick.click());
    expect(pick.disabled).toBe(true);
    await vi.waitFor(() => expect(pick.disabled).toBe(false));
    expect(store.getState().bundle.status).toBe(status);
  } finally {
    root.unmount();
    container.remove();
    store.setState(store.getInitialState(), true);
  }
});
