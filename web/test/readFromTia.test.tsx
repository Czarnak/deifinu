// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "../src/App";
import { ReadFromTia } from "../src/components/ReadFromTia";
import {
  HostError,
  type HostRequestOptions,
  type HostTransport,
} from "../src/transport";
import type { TiaCompile, TiaConnectionStatus, TiaRead } from "../src/transport/tiaLive";

const project = "C:/Synthetic/Plant/Plant.ap21_1";
const devices = [
  {
    deviceName: "Panel_A",
    softwareName: "HMI_A",
    typeIdentifier: null,
    screenCount: 3,
  },
  {
    deviceName: "Panel_B",
    softwareName: "HMI_B",
    typeIdentifier: null,
    screenCount: 1,
  },
];
const screensByDevice: Record<string, { name: string; group: string }[]> = {
  Panel_A: [
    { name: "Overview", group: "" },
    { name: "Detail", group: "Content" },
    { name: "Popup", group: "PopUp/Small" },
  ],
  Panel_B: [{ name: "Start", group: "" }],
};
const read: TiaRead = {
  workspace: { workspaceId: "live", screens: [], diagnostics: [] },
  selected: ["Panel_A/Screens/Overview.screen.hmi.yml"],
  deviceName: "Panel_A",
  softwareName: "HMI_A",
  exportedScreens: ["Overview", "Detail"],
  warnings: ["Synthetic warning"],
};

interface Call {
  method: string;
  params: unknown;
  options?: HostRequestOptions;
}

let container: HTMLDivElement;
let root: Root;
let calls: Call[];
let portals: { processId: number; projectPath: string | null; mode: string }[];
let finishRead: ((value: TiaRead) => void) | null;
let failRead: ((error: Error) => void) | null;
let cancelCompletesRead: boolean;
let attachedModified: boolean;
let publishedWorkspace: string | null;
let finishCompile: ((value: TiaCompile) => void) | null;
let failCompile: ((error: Error) => void) | null;
let availableDevices: typeof devices;
let connection: TiaConnectionStatus;
let onConnection: ((params: unknown) => void) | undefined;
let statusReply: (() => Promise<TiaConnectionStatus>) | null;

function changeConnection(attachment: TiaConnectionStatus["attachment"], offlineWorkspaceId: string | null = null) {
  connection = { attachment, revision: connection.revision + 1, offlineWorkspaceId };
  onConnection?.(connection);
  return connection;
}

function compiled(overrides: Partial<TiaCompile> = {}): TiaCompile {
  return {
    deviceName: "Panel_A",
    softwareName: "HMI_A",
    state: "Success",
    errorCount: 0,
    warningCount: 0,
    durationMs: 12_345,
    messages: [],
    messagesTruncated: false,
    isModified: false,
    becameModified: true,
    saved: false,
    notSavedReason: null,
    warnings: [],
    ...overrides,
  };
}

function compilerMessages(count: number, state: string) {
  return Array.from({ length: count }, (_, index) => ({
    depth: index === 0 ? 0 : 1,
    path: `Message ${index + 1}`,
    description: null,
    state,
  }));
}

const transport: HostTransport = {
  mode: "desktop",
  subscribe: (method, listener) => {
    if (method === "host.editor.liveBatch") return () => undefined;
    expect(method).toBe("host.tia.attachmentChanged");
    onConnection = listener;
    return () => { onConnection = undefined; };
  },
  request: <T,>(
    method: string,
    params?: unknown,
    options?: HostRequestOptions,
  ): Promise<T> => {
    calls.push({ method, params, options });
    switch (method) {
      case "host.doctor":
        return Promise.resolve({ checks: [] } as T);
      case "host.viewer.theme":
        return Promise.resolve({} as T);
      case "host.faceplates.registry":
        return Promise.resolve({ registry: null, notice: null } as T);
      case "host.vci.planSession":
        return Promise.resolve({ screens: [{ path: read.selected[0], explicit: true, reasons: [] }] } as T);
      case "host.tia.status":
        return (statusReply?.() ?? Promise.resolve(connection)) as Promise<T>;
      case "host.tia.disconnect":
        return Promise.resolve(changeConnection("disconnected", "live") as T);
      case "host.tia.listPortals":
        return Promise.resolve({ portals } as T);
      case "host.tia.attach":
        changeConnection("attached", publishedWorkspace ?? connection.offlineWorkspaceId);
        publishedWorkspace = null;
        return Promise.resolve({
          processId: 42,
          projectPath: project,
          isModified: attachedModified,
          devices: availableDevices,
          warnings: [],
        } as T);
      case "host.tia.listScreens":
        return Promise.resolve({
          screens: screensByDevice[(params as { device: string }).device],
        } as T);
      case "host.tia.read":
        return new Promise<T>((resolve, reject) => {
          finishRead = (value) => {
            publishedWorkspace = value.workspace?.workspaceId ?? null;
            resolve(value as T);
          };
          failRead = reject;
        });
      case "host.tia.cancelRead":
        if (cancelCompletesRead) {
          failRead?.(
            new HostError(
              "cancelled",
              "Reading from TIA Portal was cancelled.",
            ),
          );
        }
        return Promise.resolve({ cancelled: cancelCompletesRead } as T);
      case "host.tia.compile":
        return new Promise<T>((resolve, reject) => {
          finishCompile = (value) => resolve(value as T);
          failCompile = reject;
        });
      case "host.tia.resultDisplayed":
        return Promise.resolve({ confirmed: true } as T);
      default:
        return Promise.reject(new Error(`Unexpected request: ${method}`));
    }
  },
};

beforeEach(() => {
  calls = [];
  portals = [
    { processId: 7, projectPath: null, mode: "WithUserInterface" },
    { processId: 42, projectPath: project, mode: "WithUserInterface" },
  ];
  finishRead = null;
  failRead = null;
  cancelCompletesRead = true;
  attachedModified = false;
  publishedWorkspace = null;
  finishCompile = null;
  failCompile = null;
  availableDevices = devices;
  connection = { attachment: "disconnected", revision: 0, offlineWorkspaceId: null };
  onConnection = undefined;
  statusReply = null;
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.useRealTimers();
});

const liveWorkspace = {
  projectPath: project,
  deviceName: "Panel_A",
  softwareName: "HMI_A",
};

function render(
  onRead: (value: TiaRead) => void = () => undefined,
  liveTarget: typeof liveWorkspace | null = null,
  onWorkspaceOffline: (workspaceId: string) => void = () => undefined,
): void {
  flushSync(() =>
    root.render(
      <ReadFromTia
        transport={transport}
        disabled={false}
        liveTarget={liveTarget}
        onRead={onRead}
        onWorkspaceOffline={onWorkspaceOffline}
      />,
    ),
  );
}

function button(name: RegExp): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")].find((candidate) =>
    name.test(candidate.textContent ?? ""),
  );
  if (!found) throw new Error(`Missing button ${String(name)}`);
  return found;
}

function checkbox(name: string): HTMLInputElement {
  const label = [...container.querySelectorAll("label")].find((candidate) =>
    candidate.textContent?.includes(name),
  );
  const input = label?.querySelector<HTMLInputElement>(
    'input[type="checkbox"]',
  );
  if (!input) throw new Error(`Missing checkbox ${name}`);
  return input;
}

async function connect(): Promise<void> {
  render();
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
}

it("attaches to the only TIA Portal with a project and lists the first device's screens", async () => {
  await connect();

  expect(calls.map((call) => call.method)).toEqual([
    "host.tia.status",
    "host.tia.listPortals",
    "host.tia.attach",
    "host.tia.listScreens",
  ]);
  expect(calls[2]?.params).toEqual({ processId: 42 });
  expect(calls[2]?.options?.timeoutMs).toBeNull();
  expect(calls[3]?.params).toEqual({ device: "Panel_A" });
  expect(container.textContent).toContain("PopUp/Small");
  expect(button(/Read whole device/).textContent).toContain("3 screens");
});

it("reads the chosen screens, shows each step, and hands the result over", async () => {
  const onRead = vi.fn();
  render(onRead);
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
  expect(button(/Read 0 selected/).disabled).toBe(true);

  flushSync(() => checkbox("Overview").click());
  flushSync(() => button(/Read 1 selected/).click());

  const readCall = calls.find((call) => call.method === "host.tia.read");
  expect(readCall?.params).toEqual({
    device: "Panel_A",
    screens: ["Overview"],
    allScreens: false,
  });
  flushSync(() =>
    readCall?.options?.onProgress?.({
      done: 2,
      total: 8,
      message: "Screen Detail",
    }),
  );
  expect(container.textContent).toContain("3/8: Screen Detail");

  finishRead?.(read);
  await vi.waitFor(() => expect(onRead).toHaveBeenCalledWith(read));
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "Read 2 screens from Panel_A (HMI_A).",
    ),
  );
  expect(container.textContent).toContain("Synthetic warning");
  expect(container.querySelector("#tia-device")).toBeNull();
  expect(button(/Disconnect from TIA/).disabled).toBe(false);
});

it("keeps a no-device attachment disconnectable and allows reattachment", async () => {
  availableDevices = [];
  const offline = vi.fn();
  render(undefined, null, offline);
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("no WinCC Unified device"));

  const disconnect = button(/Disconnect from TIA/);
  disconnect.focus();
  flushSync(() => disconnect.click());
  await vi.waitFor(() => expect(container.textContent).toContain("Disconnected from TIA Portal."));
  expect(offline).toHaveBeenCalledOnce();
  expect(offline).toHaveBeenCalledWith("live");
  expect(calls.at(-1)?.method).toBe("host.tia.disconnect");
  await vi.waitFor(() => expect(document.activeElement).toBe(button(/Read from TIA Portal/)));

  availableDevices = devices;
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
  expect(button(/Disconnect from TIA/).disabled).toBe(false);
});

it("shows a host attachment when the panel has not been opened", async () => {
  connection = { attachment: "attached", revision: 5, offlineWorkspaceId: null };
  render();

  await vi.waitFor(() => expect(button(/Disconnect from TIA/).disabled).toBe(false));
  expect(container.querySelector("#tia-device")).toBeNull();
  expect(calls.map(({ method }) => method)).toEqual(["host.tia.status"]);
});

it("refreshes a closed attached panel without overlapping requests or polling after loss", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const offline = vi.fn();
  render(undefined, null, offline);
  const statusCalls = () => calls.filter(({ method }) => method === "host.tia.status").length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(statusCalls()).toBe(1);

  availableDevices = [];
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(button(/Disconnect from TIA/).disabled).toBe(false));
  let finishStatus: ((value: TiaConnectionStatus) => void) | undefined;
  statusReply = () => new Promise((resolve) => { finishStatus = resolve; });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(statusCalls()).toBe(2);

  finishStatus?.({ attachment: "lost", revision: 2, offlineWorkspaceId: "live" });
  await vi.waitFor(() => expect(container.textContent).toContain("The connection to TIA Portal was lost."));
  expect(offline).toHaveBeenCalledExactlyOnceWith("live");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(statusCalls()).toBe(2);
});

it("distinguishes an unsolicited loss, ignoring stale status and read completion", async () => {
  const offline = vi.fn();
  const onRead = vi.fn();
  render(onRead, null, offline);
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
  flushSync(() => button(/Read whole device/).click());
  expect(button(/Disconnect from TIA/).disabled).toBe(true);
  const before = connection;
  flushSync(() => { changeConnection("lost", "previous-workspace"); });
  flushSync(() => onConnection?.(before));
  finishRead?.(read);

  await vi.waitFor(() => expect(container.textContent).toContain("The connection to TIA Portal was lost."));
  await vi.waitFor(() => expect(button(/Read from TIA Portal/).disabled).toBe(false));
  expect(container.textContent).not.toContain("Disconnected from TIA Portal.");
  expect(container.textContent).not.toContain("Disconnect from TIA");
  expect(container.querySelector("#tia-device")).toBeNull();
  expect(onRead).not.toHaveBeenCalled();
  expect(offline).toHaveBeenCalledWith("previous-workspace");
});

it("keeps a published read offline when its response follows the loss notice", async () => {
  const onRead = vi.fn();
  render(onRead);
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
  flushSync(() => button(/Read whole device/).click());

  flushSync(() => { changeConnection("lost", read.workspace.workspaceId); });
  finishRead?.({ ...read, workspace: { ...read.workspace, liveTarget: liveWorkspace } });

  await vi.waitFor(() => expect(onRead).toHaveBeenCalledExactlyOnceWith({
    ...read,
    workspace: { ...read.workspace, liveTarget: null },
  }));
  expect(container.textContent).toContain("The connection to TIA Portal was lost.");
});

it("reads the whole device with one click", async () => {
  await connect();

  flushSync(() => button(/Read whole device/).click());

  expect(calls.find((call) => call.method === "host.tia.read")?.params).toEqual(
    {
      device: "Panel_A",
      screens: [],
      allScreens: true,
    },
  );
});

it("cancels a running read without reporting an error", async () => {
  await connect();
  flushSync(() => button(/Read whole device/).click());

  flushSync(() => button(/Cancel/).click());

  await vi.waitFor(() =>
    expect(container.textContent).toContain("Read cancelled."),
  );
  expect(
    calls.find((call) => call.method === "host.tia.cancelRead")?.params,
  ).toEqual({
    requestId: calls.find((call) => call.method === "host.tia.read")?.options
      ?.requestId,
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button(/Read whole device/).disabled).toBe(false);
});

it("keeps departed views from opening a workspace after a late success", async () => {
  const onRead = vi.fn();
  const onBusyChange = vi.fn();
  cancelCompletesRead = false;
  flushSync(() =>
    root.render(
      <ReadFromTia
        transport={transport}
        disabled={false}
        onRead={onRead}
        onBusyChange={onBusyChange}
      />,
    ),
  );
  flushSync(() => button(/^Read from TIA Portal$/).click());
  await vi.waitFor(() =>
    expect(button(/Read whole device/).disabled).toBe(false),
  );
  flushSync(() => button(/Read whole device/).click());
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  const pending = calls.find((call) => call.method === "host.tia.read");
  expect(pending?.options?.requestId).toBeTruthy();

  flushSync(() => root.render(null));
  expect(
    calls.find((call) => call.method === "host.tia.cancelRead")?.params,
  ).toEqual({
    requestId: pending?.options?.requestId,
  });
  finishRead?.({} as TiaRead);
  await Promise.resolve();
  expect(onRead).not.toHaveBeenCalled();
});

it("keeps Cancel available when the request reaches the host before the read starts", async () => {
  await connect();
  cancelCompletesRead = false;
  flushSync(() => button(/Read whole device/).click());
  flushSync(() => button(/Cancel/).click());
  await vi.waitFor(() => expect(button(/Cancel/).disabled).toBe(false));

  cancelCompletesRead = true;
  flushSync(() => button(/Cancel/).click());
  await vi.waitFor(() =>
    expect(container.textContent).toContain("Read cancelled."),
  );
  expect(
    calls.filter((call) => call.method === "host.tia.cancelRead"),
  ).toHaveLength(2);
});

it("lists another device's screens when the device changes", async () => {
  await connect();
  const select = container.querySelector<HTMLSelectElement>("#tia-device");
  if (!select) throw new Error("Missing device choice");

  flushSync(() => {
    select.value = "Panel_B";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });

  await vi.waitFor(() => expect(container.textContent).toContain("Start"));
  expect(calls.at(-1)?.params).toEqual({ device: "Panel_B" });
  expect(container.textContent).not.toContain("Overview");
});

it("lets the user choose between several TIA Portals", async () => {
  portals.push({
    processId: 43,
    projectPath: "C:/Synthetic/Other/Other.ap21_1",
    mode: "WithUserInterface",
  });
  render();
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() =>
    expect(container.querySelector("#tia-portal")).not.toBeNull(),
  );
  expect(calls.map((call) => call.method)).toEqual(["host.tia.status", "host.tia.listPortals"]);
  const select = container.querySelector<HTMLSelectElement>("#tia-portal")!;
  expect(select.textContent).toContain("Other.ap21_1");

  flushSync(() => {
    select.value = "43";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  flushSync(() => button(/Connect/).click());

  await vi.waitFor(() => expect(calls[2]?.params).toEqual({ processId: 43 }));
});

it("says so when no TIA Portal has a project open", async () => {
  portals = [{ processId: 7, projectPath: null, mode: "WithUserInterface" }];
  render();

  flushSync(() => button(/Read from TIA Portal/).click());

  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "No TIA Portal with an open project",
    ),
  );
});

function confirmCompile(): void {
  flushSync(() => button(/Compile device/).click());
  expect(container.textContent).toContain(
    "Compile Panel_A (HMI_A) in Plant.ap21_1?",
  );
}

function compileCall(): Call | undefined {
  return calls.find((call) => call.method === "host.tia.compile");
}

const liveRead = {
  ...read,
  workspace: {
    ...read.workspace,
    liveTarget: liveWorkspace,
    screens: [{ name: "Overview", path: read.selected[0]!, diagnostics: [] }],
  },
};
const requests = (method: string) => calls.filter((call) => call.method === method);

async function startAppCompile(save: boolean): Promise<void> {
  localStorage.setItem("deifinu:preflight-completed", "1");
  flushSync(() => root.render(<App transport={transport} />));
  flushSync(() => button(/^Read from TIA Portal$/).click());
  await vi.waitFor(() => expect(checkbox("Overview")).toBeDefined());
  flushSync(() => checkbox("Overview").click());
  flushSync(() => button(/Read 1 selected/).click());
  finishRead?.(liveRead);
  await vi.waitFor(() => expect(container.textContent).toContain("Read 2 screens"));
  flushSync(() => button(/^Read from TIA Portal$/).click());
  await vi.waitFor(() => expect(button(/^Compile device/)).toBeDefined());
  confirmCompile();
  const optIn = checkbox("Save the project after compiling");
  expect(optIn.checked).toBe(false);
  if (save) flushSync(() => optIn.click());
  flushSync(() => button(/^Compile$/).click());
  expect(compileCall()?.params).toEqual({ device: "Panel_A", save });
}

it("reopens the active device without demoting the live workspace by attaching again", async () => {
  await startAppCompile(true);
  expect(requests("host.tia.attach")).toHaveLength(1);
  flushSync(() => changeConnection("attached", "unrelated-old-offline-id"));
  finishCompile?.(compiled({ saved: true }));
  await vi.waitFor(() => expect(requests("host.tia.read")).toHaveLength(2));
  finishRead?.(liveRead);
});

it("reattaches after a refused save so a fresh check can clear the modified flag", async () => {
  await startAppCompile(true);
  failCompile?.(new HostError("project_modified", "Project changed."));
  await vi.waitFor(() => expect(container.textContent).toContain("Project changed."));
  flushSync(() => button(/^Read from TIA Portal$/).click());
  await vi.waitFor(() => expect(requests("host.tia.attach")).toHaveLength(2));
  await vi.waitFor(() => expect(button(/^Compile device/).disabled).toBe(false));
  confirmCompile();
  expect(button(/^Compile$/).disabled).toBe(false);
  expect(container.textContent).not.toContain("Saved folder for live compiled resources");
});

it("opens a newly published refresh offline when loss precedes its reply", async () => {
  await startAppCompile(true);
  finishCompile?.(compiled({ saved: true }));
  await vi.waitFor(() => expect(requests("host.tia.read")).toHaveLength(2));
  flushSync(() => changeConnection("lost", "refreshed"));
  expect(button(/^Open VCI workspace$/).disabled).toBe(true);
  finishRead?.({ ...liveRead, workspace: { ...liveRead.workspace, workspaceId: "refreshed" } });
  await vi.waitFor(() => expect(requests("host.vci.planSession").at(-1)?.params)
    .toMatchObject({ workspaceId: "refreshed" }));
  expect(container.textContent).toContain("Compiled and saved.");
  expect(container.textContent).toContain("available offline");
  expect(container.textContent).not.toContain("Saved folder for live compiled resources");
  expect(button(/^Open VCI workspace$/).disabled).toBe(false);
  expect(requests("host.tia.compile")).toHaveLength(1);
});

it.each(["saved", "compile only", "unknown"])(
  "retains the %s outcome when a loss arrives between the reply and React commit", async (outcome) => {
    localStorage.setItem("deifinu:preflight-completed", "1");
    flushSync(() => root.render(<App transport={transport} />));
    flushSync(() => button(/^Read from TIA Portal$/).click());
    await vi.waitFor(() => expect(button(/^Compile device/)).toBeDefined());
    confirmCompile();
    if (outcome !== "compile only") flushSync(() => checkbox("Save the project after compiling").click());
    flushSync(() => button(/^Compile$/).click());
    if (outcome === "unknown") failCompile?.(new HostError("session_lost", "Reply missing."));
    else finishCompile?.(compiled({ saved: outcome === "saved" }));
    await Promise.resolve();
    changeConnection("lost");
    await vi.waitFor(() => expect(requests("host.tia.resultDisplayed")).toHaveLength(1));
    expect(container.textContent).toContain(outcome === "saved" ? "Compiled and saved."
      : outcome === "unknown" ? "compile result is unknown" : "Compiled Panel_A");
    expect(requests("host.tia.read")).toHaveLength(0);
  },
);

it.each(["compile", "refresh"])("keeps the App result when switching rail views during %s", async (phase) => {
  await startAppCompile(true);
  const openProject = button(/^Open project$/);
  const registry = container.querySelector<HTMLButtonElement>('button[aria-label="Faceplate registry"]')!;
  const canvas = container.querySelector<HTMLButtonElement>('button[aria-label="Canvas"]')!;
  if (phase === "compile") flushSync(() => registry.click());
  finishCompile?.(compiled({ saved: true }));
  await vi.waitFor(() => expect(requests("host.tia.read")).toHaveLength(2));
  await vi.waitFor(() => expect(container.textContent).toContain("Compiled and saved."));
  if (phase === "refresh") flushSync(() => registry.click());
  expect(requests("host.tia.cancelRead")).toHaveLength(0);
  expect(openProject.disabled).toBe(true);
  finishRead?.(liveRead);
  await vi.waitFor(() => expect(container.textContent).toContain("Compiled and saved. Read 2 screens"));
  expect(container.textContent?.match(/Compiled and saved\./g)).toHaveLength(1);
  expect(requests("host.tia.compile")).toHaveLength(1);
  expect(requests("host.tia.read").map((call) => call.params)).toEqual([
    { device: "Panel_A", screens: ["Overview"], allScreens: false },
    { device: "Panel_A", screens: ["Overview"], allScreens: false },
  ]);
  flushSync(() => canvas.click());
  expect(button(/^Open project$/).disabled).toBe(false);
});

it.each(["compile only", "refused", "compiler errors", "failed request"])(
  "reports %s once at App level without saving again or refreshing",
  async (outcome) => {
    await startAppCompile(outcome !== "compile only");
    const registry = container.querySelector<HTMLButtonElement>('button[aria-label="Faceplate registry"]')!;
    const canvas = container.querySelector<HTMLButtonElement>('button[aria-label="Canvas"]')!;
    flushSync(() => registry.click());
    const expected = {
      "compile only": "Save the project in TIA Portal so Deifinu reads this compile.",
      refused: "Save refused because the project changed.",
      "compiler errors": "Project was not saved because compilation failed.",
      "failed request": "The compiler service failed.",
    }[outcome]!;
    if (outcome === "compile only") finishCompile?.(compiled());
    else if (outcome === "compiler errors")
      finishCompile?.(compiled({ state: "Error", errorCount: 1, notSavedReason: expected }));
    else failCompile?.(new HostError(outcome === "refused" ? "project_modified" : "internal_error", expected));

    await vi.waitFor(() => expect(requests("host.tia.resultDisplayed")).toHaveLength(1));
    expect(container.textContent?.split(expected)).toHaveLength(2);
    expect(requests("host.tia.compile")).toHaveLength(1);
    expect(requests("host.tia.read")).toHaveLength(1);
    flushSync(() => canvas.click());
    expect(button(/^Open project$/).disabled).toBe(false);
  },
);

it.each(["compile", "refresh"])(
  "keeps the correct save status after attachment loss during %s and ignores a late reply",
  async (phase) => {
    await startAppCompile(true);
    if (phase === "refresh") {
      finishCompile?.(compiled({ saved: true }));
      await vi.waitFor(() => expect(requests("host.tia.read")).toHaveLength(2));
    }
    const lateRead = finishRead;
    flushSync(() => changeConnection("lost", "live"));
    if (phase === "compile") {
      expect(container.textContent).toContain("compile result is unknown");
      expect(container.textContent).not.toContain("Compiled and saved.");
    } else {
      expect(container.textContent?.match(/Compiled and saved\./g)).toHaveLength(1);
      expect(container.textContent).toContain("could not refresh");
    }
    expect(button(/^Open project$/).disabled).toBe(false);
    flushSync(() => button(/^Read from TIA Portal$/).click());
    await vi.waitFor(() => expect(button(/^Read whole device/)).toBeDefined());
    flushSync(() => button(/^Read whole device/).click());
    finishRead?.({
      ...liveRead,
      workspace: { ...liveRead.workspace, workspaceId: "replacement" },
      warnings: ["Replacement workspace"],
    });
    await vi.waitFor(() => expect(container.textContent).toContain("Replacement workspace"));
    if (phase === "compile") finishCompile?.(compiled({ saved: true }));
    else lateRead?.({ ...liveRead, warnings: ["Stale workspace"] });
    await Promise.resolve();
    expect(container.textContent).toContain("Replacement workspace");
    expect(container.textContent).not.toContain("Stale workspace");
    expect(requests("host.vci.planSession").at(-1)?.params).toMatchObject({ workspaceId: "replacement" });
    expect(requests("host.tia.compile")).toHaveLength(1);
    expect(requests("host.tia.read")).toHaveLength(phase === "compile" ? 2 : 3);
  },
);

it("reports a save received just after loss without rereading a disconnected project", async () => {
  await startAppCompile(true);
  flushSync(() => changeConnection("lost", "live"));
  expect(container.textContent).toContain("compile result is unknown");
  finishCompile?.(compiled({ saved: true }));
  await vi.waitFor(() => expect(requests("host.tia.resultDisplayed")).toHaveLength(1));
  expect(container.textContent?.match(/Compiled and saved\./g)).toHaveLength(1);
  expect(container.textContent).toContain("could not refresh");
  expect(container.textContent).not.toContain("compile result is unknown");
  expect(requests("host.tia.read")).toHaveLength(1);
});

it("acknowledges the visible unknown result when a loss notice precedes the failed reply", async () => {
  await startAppCompile(true);
  flushSync(() => changeConnection("lost", "live"));
  expect(container.textContent).toContain("compile result is unknown");
  failCompile?.(new HostError("session_lost", "Late failure."));
  await vi.waitFor(() => expect(requests("host.tia.resultDisplayed").map((call) => call.params))
    .toEqual([{ requestId: compileCall()?.options?.requestId }]));
  expect(container.textContent?.match(/compile result is unknown/g)).toHaveLength(1);
  expect(container.textContent).not.toContain("Late failure.");
  expect(requests("host.tia.read")).toHaveLength(1);
});

it.each(["session_lost", "worker_timeout", "disposed"])(
  "reports an unknown outcome after %s without retrying the save", async (code) => {
    await startAppCompile(true);
    failCompile?.(new HostError(code, "No reply."));
    await vi.waitFor(() => expect(container.textContent).toContain("compile result is unknown"));
    expect(container.textContent).not.toContain("Compiled and saved.");
    expect(requests("host.tia.compile")).toHaveLength(1);
    expect(requests("host.tia.read")).toHaveLength(1);
  },
);

it("preserves a confirmed save when refreshing fails", async () => {
  await startAppCompile(true);
  finishCompile?.(compiled({ saved: true }));
  await vi.waitFor(() => expect(requests("host.tia.read")).toHaveLength(2));
  failRead?.(new HostError("session_lost", "Refresh unavailable."));
  await vi.waitFor(() => expect(container.textContent).toContain("Refresh unavailable."));
  expect(container.textContent?.match(/Compiled and saved\./g)).toHaveLength(1);
  expect(requests("host.tia.compile")).toHaveLength(1);
  expect(requests("host.tia.read")).toHaveLength(2);
});

it("compiles without saving after the confirmation and reminds to save", async () => {
  await connect();
  confirmCompile();
  expect(container.textContent).toContain(
    "hardware configuration and HMI software",
  );
  expect(checkbox("Save the project after compiling").checked).toBe(false);

  flushSync(() => button(/^Compile$/).click());

  expect(compileCall()?.params).toEqual({ device: "Panel_A", save: false });
  expect(compileCall()?.options?.timeoutMs).toBeNull();
  expect(container.textContent).toContain("Compiling Panel_A…");
  flushSync(() =>
    compileCall()?.options?.onProgress?.({
      done: 0,
      total: 1,
      message: "Compiling HMI_A (TIA Portal may be busy for a while)",
    }),
  );
  expect(container.textContent).toContain("1/1: Compiling HMI_A");
  expect(button(/Cancel/).disabled).toBe(true);
  expect(container.textContent).toContain("can't be stopped");
  expect(requests("host.tia.resultDisplayed")).toHaveLength(0);

  finishCompile?.(compiled());
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "Compiled Panel_A (HMI_A) in 12.3 s: Success, 0 errors, 0 warnings.",
    ),
  );
  expect(container.textContent).toContain(
    "Save the project in TIA Portal so Deifinu reads this compile.",
  );
  await vi.waitFor(() => expect(requests("host.tia.resultDisplayed").map((call) => call.params))
    .toEqual([{ requestId: compileCall()?.options?.requestId }]));
  expect(calls.filter((call) => call.method === "host.tia.read")).toHaveLength(
    0,
  );
});

it("remembers the save choice, starting with off", async () => {
  await connect();
  confirmCompile();
  flushSync(() => checkbox("Save the project after compiling").click());
  flushSync(() => button(/^Cancel$/).click());
  root.unmount();
  root = createRoot(container);

  await connect();
  confirmCompile();

  expect(checkbox("Save the project after compiling").checked).toBe(true);
});

it("refuses to compile and save a project with unsaved changes", async () => {
  attachedModified = true;
  await connect();
  confirmCompile();
  expect(button(/^Compile$/).disabled).toBe(false);

  flushSync(() => checkbox("Save the project after compiling").click());

  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "The project has unsaved changes",
  );
  expect(button(/^Compile$/).disabled).toBe(true);
});

it("shows every message of a failed compile and why it was not saved", async () => {
  localStorage.setItem("deifinu.tia.saveAfterCompile", "true");
  await connect();
  confirmCompile();
  flushSync(() => button(/^Compile$/).click());
  expect(compileCall()?.params).toEqual({ device: "Panel_A", save: true });

  finishCompile?.(
    compiled({
      state: "Error",
      errorCount: 12,
      messages: compilerMessages(12, "Error"),
      notSavedReason:
        "The compile reported errors, so the project was not saved.",
    }),
  );

  await vi.waitFor(() => expect(container.textContent).toContain("Message 12"));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "so the project was not saved",
  );
  expect(container.textContent).not.toContain("Save the project in TIA Portal");
  expect(container.textContent).not.toContain("Compiled and saved.");
});

it("shows the first messages of a compile without errors", async () => {
  await connect();
  confirmCompile();
  flushSync(() => button(/^Compile$/).click());

  finishCompile?.(
    compiled({
      state: "Warning",
      warningCount: 12,
      messages: compilerMessages(12, "Warning"),
    }),
  );

  await vi.waitFor(() => expect(container.textContent).toContain("Message 10"));
  expect(container.textContent).not.toContain("Message 11");
  expect(container.textContent).toContain("2 more messages");
});

it("reads the last read again after compiling and saving", async () => {
  const onRead = vi.fn();
  localStorage.setItem("deifinu.tia.saveAfterCompile", "true");
  render(onRead, liveWorkspace);
  flushSync(() => button(/Read from TIA Portal/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
  flushSync(() => checkbox("Overview").click());
  flushSync(() => button(/Read 1 selected/).click());
  finishRead?.(read);
  await vi.waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));

  flushSync(() => button(/^Read from TIA Portal$/).click());
  await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
  confirmCompile();
  flushSync(() => button(/^Compile$/).click());
  finishCompile?.(compiled({ saved: true }));

  await vi.waitFor(() =>
    expect(
      calls.filter((call) => call.method === "host.tia.read"),
    ).toHaveLength(2),
  );
  expect(
    calls.filter((call) => call.method === "host.tia.read")[1]?.params,
  ).toEqual({
    device: "Panel_A",
    screens: ["Overview"],
    allScreens: false,
  });
  finishRead?.(read);
  await vi.waitFor(() => expect(onRead).toHaveBeenCalledTimes(2));
  await vi.waitFor(() =>
    expect(container.textContent).toContain(
      "Compiled and saved. Read 2 screens from Panel_A (HMI_A).",
    ),
  );
  expect(container.textContent).not.toContain("Save the project in TIA Portal");
});

it.each([
  ["nothing was read", null, false],
  ["the workspace is no longer the live read", null, true],
  [
    "the workspace is another device's live read",
    { ...liveWorkspace, deviceName: "Panel_B" },
    true,
  ],
])(
  "does not read again when %s",
  async (_, liveTarget: typeof liveWorkspace | null, readFirst: boolean) => {
    localStorage.setItem("deifinu.tia.saveAfterCompile", "true");
    const onRead = vi.fn();
    render(onRead, liveTarget);
    flushSync(() => button(/Read from TIA Portal/).click());
    await vi.waitFor(() => expect(container.textContent).toContain("Overview"));
    if (readFirst) {
      flushSync(() => button(/Read whole device/).click());
      finishRead?.(read);
      await vi.waitFor(() => expect(onRead).toHaveBeenCalledTimes(1));
      flushSync(() => button(/^Read from TIA Portal$/).click());
      await vi.waitFor(() =>
        expect(container.textContent).toContain("Overview"),
      );
    }
    confirmCompile();
    flushSync(() => button(/^Compile$/).click());

    finishCompile?.(compiled({ saved: true }));

    await vi.waitFor(() =>
      expect(container.textContent).toContain("Compiled and saved."),
    );
    expect(
      calls.filter((call) => call.method === "host.tia.read"),
    ).toHaveLength(readFirst ? 1 : 0);
  },
);

it("reports a refused save and then offers no save until reconnecting", async () => {
  localStorage.setItem("deifinu.tia.saveAfterCompile", "true");
  await connect();
  confirmCompile();
  flushSync(() => button(/^Compile$/).click());

  failCompile?.(
    new HostError(
      "project_modified",
      "The project has unsaved changes, so Deifinu will not compile and save it.",
    ),
  );

  await vi.waitFor(() =>
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(
      "will not compile and save it",
    ),
  );
  confirmCompile();
  expect(button(/^Compile$/).disabled).toBe(true);
});
