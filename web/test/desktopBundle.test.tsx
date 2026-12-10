// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "../src/App";
import { OpenVciWorkspace } from "../src/components/OpenVciWorkspace";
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

it("opts in to compiled graphics for the selected workspace and keeps legacy requests compatible", async () => {
  const workspaceId = "synthetic-workspace";
  const path = "Demo/Panel/Screens/Overview.screen.hmi.yml";
  const folder = "C:/Synthetic/Project";
  const responses: Record<string, unknown> = {
    "host.doctor": { checks: [{ id: "rdf2xml", status: "pass", detail: "Synthetic tool" }] },
    "host.faceplates.registry": { registry: null, notice: null },
    "host.vci.pickWorkspace": { workspace: { workspaceId, screens: [{ path, name: "Overview", diagnostics: [] }], diagnostics: [] } },
    "host.vci.planSession": { screens: [{ path, explicit: true, reasons: [] }] },
    "host.vci.pickCompiledGraphicsFolder": { folder },
    "host.vci.clearCompiledGraphicsFolder": { cleared: true },
    "host.vci.buildSession": { sessionId: "synthetic-session", entries: [] },
    "host.vci.exportSession": { archive: { fileName: "synthetic.deifinu.zip" } },
  };
  const request = vi.fn((...args: Parameters<HostTransport["request"]>) => {
    const [method] = args;
    if (!Object.hasOwn(responses, method)) return Promise.reject(new Error(`Unexpected request: ${method}`));
    return Promise.resolve(responses[method]);
  });
  const transport: HostTransport = {
    mode: "desktop",
    request: <T,>(...args: Parameters<HostTransport["request"]>) => request(...args) as Promise<T>,
  };
  const container = document.createElement("div");
  const root = createRoot(container);
  document.body.append(container);
  const button = (label: string) => {
    const match = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === label);
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  };

  try {
    flushSync(() => root.render(<OpenVciWorkspace transport={transport}
      onOpen={async (entries) => { await entries; }} onWorkspaceChange={() => undefined} />));
    flushSync(() => button("Open VCI workspace").click());
    await vi.waitFor(() => expect(container.querySelector("#vci-rdf2xml-check")?.textContent).toContain("RDF2XML available"));
    flushSync(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
    await vi.waitFor(() => expect(button("Open session bundle").disabled).toBe(false));

    const selection = { workspaceId, selected: [path], excluded: [] };
    flushSync(() => button("Open session bundle").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.buildSession", selection, { timeoutMs: 120_000 });
    await vi.waitFor(() => expect(button("Choose folder").disabled).toBe(false));

    flushSync(() => button("Choose folder").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.pickCompiledGraphicsFolder", { workspaceId }, { timeoutMs: null });
    await vi.waitFor(() => expect(container.querySelector<HTMLInputElement>("#vci-compiled-folder")?.value).toBe(folder));

    const withGraphics = { ...selection, includeCompiledGraphics: true };
    flushSync(() => button("Open session bundle").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.buildSession", withGraphics, { timeoutMs: null });
    await vi.waitFor(() => expect(button("Save as .deifinu ZIP").disabled).toBe(false));

    flushSync(() => button("Save as .deifinu ZIP").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.exportSession", withGraphics, { timeoutMs: null });
    await vi.waitFor(() => expect(button("Clear compiled folder").disabled).toBe(false));

    flushSync(() => button("Clear compiled folder").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.clearCompiledGraphicsFolder", { workspaceId });
    await vi.waitFor(() => expect(container.querySelector<HTMLInputElement>("#vci-compiled-folder")?.value).toBe(""));
    flushSync(() => button("Save as .deifinu ZIP").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.exportSession", selection, { timeoutMs: null });
    await vi.waitFor(() => expect(button("Save as .deifinu ZIP").disabled).toBe(false));
  } finally {
    root.unmount();
    container.remove();
  }
});
