// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { useAppStore } from "../src/store";
import type { DoctorCheck, HostMode, HostTransport } from "../src/transport";

const marker = "deifinu:preflight-completed";
const nativeDialog = HTMLDialogElement.prototype;
const dialogMethods = ["showModal", "close"] as const;
const methodDescriptors = dialogMethods.map((method) => Object.getOwnPropertyDescriptor(nativeDialog, method));
const blockedLiveCheck: DoctorCheck = {
  id: "tia-v21", title: "TIA Portal V21.1", status: "fail", detail: "TIA Portal missing", fix: "Install V21.1.",
};

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
  localStorage.clear();
  Object.defineProperties(nativeDialog, {
    showModal: { configurable: true, value(this: HTMLDialogElement) { this.open = true; } },
    close: { configurable: true, value(this: HTMLDialogElement) { this.open = false; } },
  });
});

afterEach(() => {
  dialogMethods.forEach((method, index) => {
    const descriptor = methodDescriptors[index];
    if (descriptor) Object.defineProperty(nativeDialog, method, descriptor);
    else Reflect.deleteProperty(nativeDialog, method);
  });
  vi.restoreAllMocks();
  localStorage.clear();
  useAppStore.setState(useAppStore.getInitialState(), true);
});

type HostReply = (...args: Parameters<HostTransport["request"]>) => Promise<unknown>;

const normalResponses: Record<string, unknown> = {
  "host.doctor": { checks: [blockedLiveCheck] },
  "diagnostics.options": { reportingEnabled: false },
  "host.tia.status": { attachment: "disconnected", revision: 0, offlineWorkspaceId: null },
  "host.faceplates.registry": { registry: null, notice: null },
};
const normalReply: HostReply = (method) => Promise.resolve(normalResponses[method]);

const manifest = {
  schemaVersion: "0.1",
  name: "Synthetic open bundle",
  createdAt: "2026-01-31T12:00:00Z",
  source: { tiaVersion: "V21", project: null, hmiDevice: null, deviceType: null },
  languages: [],
  registry: null,
  contents: { screens: [], faceplates: [], scenarios: [] },
};

function renderViewer(reply = normalReply, mode: HostMode = "desktop") {
  const request = vi.fn(reply);
  const transport: HostTransport = {
    mode,
    request: <T,>(...args: Parameters<HostTransport["request"]>) => request(...args) as Promise<T>,
  };
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  flushSync(() => root.render(<App transport={transport} />));
  const button = (label: string) => {
    const match = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === label);
    if (!match) throw new Error(`Missing button: ${label}`);
    return match;
  };
  return {
    request, container, button,
    get dialog() { return container.querySelector("dialog"); },
    click(label: string) { flushSync(() => button(label).click()); },
    escape() { flushSync(() => container.querySelector("dialog")?.dispatchEvent(new Event("cancel", { cancelable: true }))); },
    dispose() { root.unmount(); container.remove(); },
  };
}

it("keeps Continue available while static checking runs and remembers the completed profile", () => {
  const reply: HostReply = (method) => method === "host.doctor" ? new Promise(() => undefined) : normalReply(method);
  const view = renderViewer(reply);
  try {
    expect(view.dialog?.open).toBe(true);
    expect(document.activeElement).toBe(view.button("Continue"));
    expect(localStorage.getItem(marker)).toBeNull();
    expect(view.button("Re-run").disabled).toBe(true);
    expect(view.button("Continue").disabled).toBe(false);
    view.click("Continue");
    expect(view.dialog?.open).toBe(false);
    expect(localStorage.getItem(marker)).toBe("1");
    expect(document.activeElement).toBe(view.button("System check"));
    expect(view.button("Open bundle")).toBeTruthy();
    expect(view.button("Open ZIP bundle")).toBeTruthy();
    expect(view.button("Open VCI workspace")).toBeTruthy();
    expect(view.button("Read from TIA Portal")).toBeTruthy();
  } finally { view.dispose(); }

  const returningViewer = renderViewer(reply);
  try { expect(returningViewer.dialog?.open).toBe(false); }
  finally { returningViewer.dispose(); }

  localStorage.clear();
  const anotherProfile = renderViewer(reply);
  try { expect(anotherProfile.dialog?.open).toBe(true); }
  finally { anotherProfile.dispose(); }
});

it("opens the offline example directly from first run without starting TIA or granting script permission", async () => {
  const startingUrl = window.location.href;
  const checks = [
    { id: "os", title: "Windows", status: "pass", detail: "Windows 11", fix: null },
    { id: "webview2", title: "WebView2", status: "pass", detail: "Installed", fix: null },
    blockedLiveCheck,
  ];
  const view = renderViewer((method) => method === "host.doctor" ? Promise.resolve({ checks }) : normalReply(method));
  try {
    await vi.waitFor(() => expect(view.dialog?.textContent).toContain("Ready for offline use."));
    expect(view.dialog?.textContent).toContain("without Siemens software");
    const example = [...view.dialog!.querySelectorAll("button")].find((item) => item.textContent === "Open example");
    expect(example).toBeDefined();
    flushSync(() => example!.click());
    expect(view.dialog?.open).toBe(false);
    expect(localStorage.getItem(marker)).toBe("1");
    expect(window.location.hash).toBe("#example=demo");
    await vi.waitFor(() => expect(useAppStore.getState().bundle.status).toBe("ready"));
    expect(useAppStore.getState().bundle).not.toHaveProperty("desktopProduced");
    expect(view.request.mock.calls.every(([method]) => Object.hasOwn(normalResponses, method))).toBe(true);
    view.click("System check");
    expect(view.dialog?.textContent).not.toContain("Open example");
  } finally {
    view.dispose();
    window.history.replaceState(null, "", startingUrl);
  }
});

it("dismisses with Escape without recording completion and restores menu focus", () => {
  const view = renderViewer();
  try {
    view.escape();
    expect(view.dialog?.open).toBe(false);
    expect(localStorage.getItem(marker)).toBeNull();
    const trigger = view.button("System check");
    expect(document.activeElement).toBe(trigger);
    view.click("System check");
    expect(view.dialog?.open).toBe(true);
    view.escape();
    expect(document.activeElement).toBe(trigger);
    expect(localStorage.getItem(marker)).toBeNull();
  } finally { view.dispose(); }
});

it("preserves the opened bundle and re-runs only static checks through the menu", async () => {
  localStorage.setItem(marker, "1");
  const store = useAppStore.getState();
  await store.openBundle([{ path: "bundle.json", read: () => Promise.resolve(JSON.stringify(manifest)) }]);
  const openedBundle = useAppStore.getState().bundle;
  const view = renderViewer((method) => method === "host.help.offline"
    ? Promise.resolve({ opened: true }) : normalReply(method));
  try {
    await vi.waitFor(() => expect(useAppStore.getState().doctor.status).toBe("ready"));
    view.click("System check");
    const liveDetails = view.container.querySelector<HTMLDetailsElement>('[data-system-check-feature="live"]');
    expect(liveDetails?.open).toBe(false);
    view.click("Re-run");
    await vi.waitFor(() => expect(view.button("Re-run").disabled).toBe(false));
    expect(view.request.mock.calls.filter(([method]) => method === "host.doctor")).toEqual([["host.doctor"], ["host.doctor"]]);
    view.click("Help");
    expect(view.request).toHaveBeenLastCalledWith("host.help.offline");
    await vi.waitFor(() => expect(view.dialog?.textContent).toContain("Offline guide opened."));
    expect(view.request.mock.calls.some(([method]) => method.startsWith("host.readiness."))).toBe(false);
    view.click("Continue");
    expect(useAppStore.getState().bundle).toBe(openedBundle);
    expect(view.container.textContent).toContain("Synthetic open bundle");
  } finally { view.dispose(); }
});

it("opens and focuses the affected feature from a readiness link", async () => {
  let doctorCalls = 0;
  let finishRefresh: (report: unknown) => void = () => undefined;
  const refresh = new Promise((resolve) => { finishRefresh = resolve; });
  const view = renderViewer((method) => method === "host.doctor" && ++doctorCalls === 2 ? refresh : normalReply(method));
  try {
    view.click("Continue");
    await vi.waitFor(() => expect(view.button("Check TIA requirements")).toBeDefined());
    const opener = view.button("Check TIA requirements");
    view.click("Check TIA requirements");
    const details = view.dialog?.querySelector<HTMLDetailsElement>('[data-system-check-feature="live"]');
    expect(view.dialog?.open).toBe(true);
    expect(details?.open).toBe(true);
    expect(document.activeElement).toBe(details?.querySelector("summary"));
    view.click("Re-run");
    expect(view.button("Re-run").disabled).toBe(true);
    expect(view.button("Check TIA requirements")).toBe(opener);
    view.click("Continue");
    expect(document.activeElement).toBe(opener);
    finishRefresh(normalResponses["host.doctor"]);
    await vi.waitFor(() => expect(useAppStore.getState().doctor.status).toBe("ready"));
    expect(view.button("Check TIA requirements")).toBe(opener);
  } finally { finishRefresh(normalResponses["host.doctor"]); view.dispose(); }
});

it("opens a VCI workspace while initial live readiness checks are pending", async () => {
  localStorage.setItem(marker, "1");
  let finishInitial: (report: unknown) => void = () => undefined;
  const initialCheck = new Promise((resolve) => { finishInitial = resolve; });
  const view = renderViewer((method) => {
    if (method === "host.doctor") return initialCheck;
    if (method === "host.vci.pickWorkspace") return Promise.resolve({ workspace: { workspaceId: "synthetic", screens: [], diagnostics: [] } });
    return normalReply(method);
  });
  try {
    view.click("Open VCI workspace");
    await vi.waitFor(() => expect(view.button("Choose folder").disabled).toBe(false));
    expect(view.request.mock.calls.map(([method]) => method).filter((method) => method.startsWith("host.doctor")))
      .toEqual(["host.doctor"]);
    finishInitial({ checks: [blockedLiveCheck] });
    await vi.waitFor(() => expect(view.button("Check TIA requirements").disabled).toBe(false));
    expect(view.button("Choose folder").disabled).toBe(false);
  } finally { finishInitial({ checks: [] }); view.dispose(); }
});

it("continues when profile storage is unavailable and hides desktop controls in web mode", () => {
  const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("Unavailable"); });
  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Unavailable"); });
  const desktop = renderViewer();
  try {
    expect(desktop.dialog?.open).toBe(true);
    desktop.click("Continue");
    expect(desktop.dialog?.open).toBe(false);
    expect(setItem).toHaveBeenCalledWith(marker, "1");
  } finally { desktop.dispose(); }

  getItem.mockClear();
  setItem.mockClear();
  const web = renderViewer(normalReply, "web");
  try {
    expect(web.dialog).toBeNull();
    expect(web.container.textContent).toContain("Welcome to Deifinu");
    expect(web.container.textContent).not.toContain("System check");
    expect(web.container.textContent).not.toContain("Read from TIA Portal");
    expect(web.request).not.toHaveBeenCalled();
    expect(getItem).not.toHaveBeenCalledWith(marker);
    expect(setItem).not.toHaveBeenCalledWith(marker, expect.anything());
  } finally { web.dispose(); }
});
