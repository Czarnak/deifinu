// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { OpenVciWorkspace } from "../src/components/OpenVciWorkspace";
import { useAppStore } from "../src/store";
import type { HostTransport } from "../src/transport";
import type { TiaRead } from "../src/transport/tiaLive";

beforeEach(() => localStorage.setItem("deifinu:preflight-completed", "1"));
afterEach(() => localStorage.removeItem("deifinu:preflight-completed"));

const manifest = {
  schemaVersion: "0.1",
  name: "Synthetic previous bundle",
  createdAt: "2026-01-31T12:00:00Z",
  source: { tiaVersion: "V21", project: null, hmiDevice: null, deviceType: null },
  languages: [],
  registry: null,
  contents: { screens: [], faceplates: [], scenarios: [] },
};
const rdf2xmlCheck = {
  id: "rdf2xml", title: "RDF2XML", status: "pass", detail: "Synthetic tool", fix: null,
};

it("marks only a mounted desktop viewer ready for its native window", () => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  const request: HostTransport["request"] = <T,>() => Promise.resolve({ checks: [] } as T);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    flushSync(() => root.render(<App transport={{ mode: "desktop", request }} />));
    expect(document.documentElement.dataset.viewerReady).toBe("true");
    flushSync(() => root.render(<App transport={{ mode: "web", request }} />));
    expect(document.documentElement.dataset.viewerReady).toBeUndefined();
    flushSync(() => root.render(<App transport={{ mode: "desktop", request }} />));
    expect(document.documentElement.dataset.viewerReady).toBe("true");
  } finally {
    root.unmount();
    container.remove();
    useAppStore.setState(useAppStore.getInitialState(), true);
  }
  expect(document.documentElement.dataset.viewerReady).toBeUndefined();
});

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
      if (method === "host.doctor.rdf2xml") return Promise.resolve(rdf2xmlCheck as T);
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

it("keeps the previous bundle until the user accepts a partial preview", async () => {
  const store = useAppStore;
  store.setState(store.getInitialState(), true);
  const workspaceId = "native-preview";
  const path = "Demo/Panel/Screens/Overview.screen.hmi.yml";
  const folder = "C:/Synthetic/I/0/Saved";
  const requiredGaps = [{ code: "missing-graphic", path, message: "Graphic ‘Status’ is unavailable." }];
  const updatedGaps = [{ code: "missing-list", path, message: "Text list ‘Status’ is unavailable." }];
  const responses: Record<string, unknown> = {
    "host.doctor": { checks: [] },
    "host.faceplates.registry": { registry: null, notice: null },
    "host.vci.pickWorkspace": { workspace: {
      workspaceId, nativeCompiledResources: true, screens: [{ path, name: "Overview", diagnostics: [] }], diagnostics: [],
    } },
    "host.vci.planSession": { screens: [{ path, explicit: true, reasons: [] }] },
    "host.vci.pickCompiledGraphicsFolder": { folder },
    "host.vci.readSessionFile": { content: JSON.stringify({ ...manifest, name: "Partial test bundle" }) },
  };
  let validSnapshot = true;
  let pendingBuild: Promise<unknown> | undefined;
  type Consent = { previewConsentToken?: string; confirmUnverifiedCompiled?: boolean };
  const request = vi.fn((method: string, params?: Consent) => {
    if (method === "host.vci.buildSession") {
      if (pendingBuild) return pendingBuild;
      if (!validSnapshot) return Promise.reject(new Error("The Saved catalog is corrupt."));
      if (!params?.confirmUnverifiedCompiled) return Promise.reject(new Error("Confirm this exact compile and workspace pair."));
      switch (params?.previewConsentToken) {
        case "original-offer":
          return Promise.resolve({ previewConsentRequired: true, previewConsentToken: "updated-offer", requiredGaps: updatedGaps });
        case "updated-offer":
          return Promise.resolve({ sessionId: "partial", entries: ["bundle.json"], requiredGaps: updatedGaps });
        default:
          return Promise.resolve({ previewConsentRequired: true, previewConsentToken: "original-offer", requiredGaps });
      }
    }
    if (method === "host.vci.exportSession") return Promise.reject(new Error("Required graphics are missing."));
    if (!Object.hasOwn(responses, method)) return Promise.reject(new Error(`Unexpected request: ${method}`));
    return Promise.resolve(responses[method]);
  });
  const transport: HostTransport = {
    mode: "desktop",
    request: <T,>(method: string, params?: unknown) => request(method, params as Consent) as Promise<T>,
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const button = (label: string) => [...container.querySelectorAll("button")]
    .find((candidate) => candidate.textContent?.trim() === label);
  const click = (label: string) => flushSync(() => {
    const target = button(label);
    if (!target || target.disabled) throw new Error(`Button is unavailable: ${label}`);
    target.click();
  });
  try {
    flushSync(() => root.render(<App transport={transport} />));
    click("Open VCI workspace");
    await vi.waitFor(() => expect(button("Choose folder")?.disabled).toBe(false));
    click("Choose folder");
    await vi.waitFor(() => expect(button("Clear compiled folder")?.disabled).toBe(false));
    flushSync(() => container.querySelector<HTMLInputElement>('.vci-option input[type="checkbox"]')?.click());
    await vi.waitFor(() => expect(button("Open session bundle")?.disabled).toBe(false));
    await store.getState().openBundle([{ path: "bundle.json", read: () => Promise.resolve(JSON.stringify(manifest)) }]);
    const previous = store.getState().bundle;
    const selection = { workspaceId, selected: [path], excluded: [], includeCompiledGraphics: true };
    const confirmedSelection = { ...selection, confirmUnverifiedCompiled: true };

    click("Open session bundle");
    await vi.waitFor(() => expect(container.textContent).toContain("Confirm this exact compile and workspace pair."));
    expect(request).toHaveBeenLastCalledWith("host.vci.buildSession", selection);
    expect(button("Open partial preview")).toBeUndefined();
    flushSync(() => container.querySelector<HTMLInputElement>('.vci-compiled input[type="checkbox"]')?.click());

    click("Open session bundle");
    await vi.waitFor(() => expect(button("Open partial preview")).toBeDefined());
    expect(container.textContent).toContain(requiredGaps[0]?.message);
    expect(store.getState().bundle).toBe(previous);
    expect(request.mock.calls.some(([method]) => method === "host.vci.readSessionFile")).toBe(false);
    click("Dismiss");
    expect(button("Open partial preview")).toBeUndefined();
    expect(store.getState().bundle).toBe(previous);

    click("Open session bundle");
    await vi.waitFor(() => expect(button("Open partial preview")).toBeDefined());
    click("Open partial preview");
    await vi.waitFor(() => expect(container.textContent).toContain(updatedGaps[0]?.message));
    expect(store.getState().bundle).toBe(previous);
    expect(request).toHaveBeenLastCalledWith("host.vci.buildSession", { ...confirmedSelection, previewConsentToken: "original-offer" });
    expect(request.mock.calls.some(([method]) => method === "host.vci.readSessionFile")).toBe(false);

    click("Open partial preview");
    await vi.waitFor(() => expect(container.textContent).toContain("Incomplete preview."));
    expect(request).toHaveBeenCalledWith("host.vci.buildSession", { ...confirmedSelection, previewConsentToken: "updated-offer" });
    expect(store.getState().bundle).toMatchObject({ status: "ready", source: "vciSession", previewGaps: updatedGaps });

    click("Save as .deifinu ZIP");
    await vi.waitFor(() => expect(container.textContent).toContain("Required graphics are missing."));
    expect(request).toHaveBeenCalledWith("host.vci.exportSession", confirmedSelection);

    validSnapshot = false;
    click("Open session bundle");
    await vi.waitFor(() => expect(container.textContent).toContain("The Saved catalog is corrupt."));
    expect(request).toHaveBeenLastCalledWith("host.vci.buildSession", confirmedSelection);
    expect(button("Open partial preview")).toBeUndefined();
    expect(container.textContent).toContain("Incomplete preview.");

    let finishBuild: (result: unknown) => void = () => undefined;
    pendingBuild = new Promise((resolve) => { finishBuild = resolve; });
    click("Open session bundle");
    await store.getState().openBundle([{ path: "bundle.json", read: () => Promise.resolve(JSON.stringify(manifest)) }]);
    const newer = store.getState().bundle;
    finishBuild({ sessionId: "slow", entries: ["bundle.json"] });
    await vi.waitFor(() => expect(button("Open session bundle")?.disabled).toBe(false));
    expect(store.getState().bundle).toBe(newer);
  } finally {
    root.unmount();
    container.remove();
    store.setState(store.getInitialState(), true);
  }
});

it.each([
  {
    description: "opts in to compiled graphics for the selected workspace and keeps legacy requests compatible",
    check: rdf2xmlCheck,
    toolStatus: "RDF2XML available",
    selectCompiledFolder: true,
  },
  {
    description: "keeps basic VCI import available when RDF2XML is missing",
    check: { ...rdf2xmlCheck, status: "warn", detail: "Plugins folder missing", fix: "Repair Unified tools." },
    toolStatus: "RDF2XML unavailable. Plugins folder missing",
    selectCompiledFolder: false,
  },
  {
    description: "keeps basic VCI import available when the RDF2XML response is malformed",
    check: { status: "pass" },
    toolStatus: "RDF2XML check unavailable",
    selectCompiledFolder: false,
  },
])("$description", async ({ check, toolStatus, selectCompiledFolder }) => {
  const workspaceId = "synthetic-workspace";
  const path = "Demo/Panel/Screens/Overview.screen.hmi.yml";
  const folder = "C:/Synthetic/Project";
  const responses: Record<string, unknown> = {
    "host.doctor.rdf2xml": check,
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
    await vi.waitFor(() => expect(container.querySelector("#vci-rdf2xml-check")?.textContent).toContain(toolStatus));
    expect(request).toHaveBeenCalledWith("host.doctor.rdf2xml");
    expect(request).not.toHaveBeenCalledWith("host.doctor");
    flushSync(() => container.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
    await vi.waitFor(() => expect(button("Open session bundle").disabled).toBe(false));

    const selection = { workspaceId, selected: [path], excluded: [] };
    flushSync(() => button("Open session bundle").click());
    expect(request).toHaveBeenLastCalledWith("host.vci.buildSession", selection, { timeoutMs: 120_000 });
    await vi.waitFor(() => expect(button("Choose folder").disabled).toBe(false));
    if (!selectCompiledFolder) return;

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

it("keeps a generated workspace and its screen selection when TIA disconnects", async () => {
  const projectPath = "C:/Synthetic/Project/Factory.ap21_1";
  const path = "Demo/Panel/Screens/Overview.screen.hmi.yml";
  const workspaceId = "synthetic-live";
  const liveTarget = { projectPath, deviceName: "Panel", softwareName: "HMI" };
  const read: TiaRead = {
    workspace: { workspaceId, screens: [{ path, name: "Overview", diagnostics: [] }], diagnostics: [], liveTarget },
    selected: [path], compiledFolder: "C:/Synthetic/Project/Saved", deviceName: "Panel",
    softwareName: "HMI", exportedScreens: ["Overview"], warnings: [],
  };
  const responses: Record<string, unknown> = {
    "host.doctor.rdf2xml": rdf2xmlCheck,
    "host.faceplates.registry": { registry: null, notice: null },
    "host.tia.status": { attachment: "disconnected", revision: 0, offlineWorkspaceId: null },
    "host.tia.listPortals": { portals: [{ processId: 42, mode: "WithUserInterface", projectPath }] },
    "host.tia.attach": {
      processId: 42, projectPath, isModified: false, warnings: [],
      devices: [{ deviceName: "Panel", softwareName: "HMI", typeIdentifier: null, screenCount: 1 }],
    },
    "host.tia.listScreens": { screens: [{ name: "Overview", group: "" }] },
    "host.tia.read": read,
    "host.tia.disconnect": { attachment: "disconnected", revision: 2, offlineWorkspaceId: workspaceId },
    "host.vci.planSession": { screens: [{ path, explicit: true, reasons: [] }] },
    "host.vci.buildSession": { sessionId: "synthetic-session", entries: [] },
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
  document.body.append(container);
  const root = createRoot(container);
  const onOpen = vi.fn(async (...args: [entries: Promise<unknown>, desktopProduced?: boolean]) => {
    await args[0];
  });
  const onWorkspaceChange = vi.fn();
  const button = (label: string) => {
    const match = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim().startsWith(label));
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  };
  const folder = () => container.querySelector<HTMLInputElement>("#vci-compiled-folder")?.value;

  try {
    flushSync(() => root.render(<OpenVciWorkspace transport={transport} onOpen={onOpen} onWorkspaceChange={onWorkspaceChange} />));
    flushSync(() => button("Read from TIA Portal").click());
    await vi.waitFor(() => expect(button("Read whole device").disabled).toBe(false));
    flushSync(() => button("Read whole device").click());
    await vi.waitFor(() => expect(button("Open session bundle").disabled).toBe(false));
    expect(folder()).toBe(read.compiledFolder);
    flushSync(() => button("Open session bundle").click());
    await vi.waitFor(() => expect(button("Disconnect from TIA").disabled).toBe(false));
    expect(onOpen.mock.calls[0]?.[1]).toBe(true);

    flushSync(() => button("Disconnect from TIA").click());
    await vi.waitFor(() => {
      expect(container.textContent).toContain("Disconnected from TIA Portal.");
      expect(folder()).toBe("");
      expect(button("Open session bundle").disabled).toBe(false);
    });
    expect(container.querySelector<HTMLInputElement>('.vci-selection input[type="checkbox"]')?.checked).toBe(true);
    expect(onWorkspaceChange).toHaveBeenCalledTimes(1);
    expect(onOpen).toHaveBeenCalledTimes(1);

    flushSync(() => button("Open session bundle").click());
    expect(request).toHaveBeenLastCalledWith(
      "host.vci.buildSession", { workspaceId, selected: [path], excluded: [] }, { timeoutMs: 120_000 },
    );
    await vi.waitFor(() => expect(onOpen.mock.calls[1]?.[1]).toBe(false));
    await vi.waitFor(() => expect(button("Open session bundle").disabled).toBe(false));
  } finally {
    root.unmount();
    container.remove();
  }
});
