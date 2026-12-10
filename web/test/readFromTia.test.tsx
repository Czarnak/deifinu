// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ReadFromTia } from "../src/components/ReadFromTia";
import {
  HostError,
  type HostRequestOptions,
  type HostTransport,
} from "../src/transport";
import type { TiaRead } from "../src/transport/tiaLive";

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
  compiledFolder: "C:/Synthetic/Plant",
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

const transport: HostTransport = {
  mode: "desktop",
  request: <T,>(
    method: string,
    params?: unknown,
    options?: HostRequestOptions,
  ): Promise<T> => {
    calls.push({ method, params, options });
    switch (method) {
      case "host.tia.listPortals":
        return Promise.resolve({ portals } as T);
      case "host.tia.attach":
        return Promise.resolve({
          processId: 42,
          projectPath: project,
          isModified: false,
          devices,
          warnings: [],
        } as T);
      case "host.tia.listScreens":
        return Promise.resolve({
          screens: screensByDevice[(params as { device: string }).device],
        } as T);
      case "host.tia.read":
        return new Promise<T>((resolve, reject) => {
          finishRead = (value) => resolve(value as T);
          failRead = reject;
        });
      case "host.tia.cancelRead":
        if (cancelCompletesRead) {
          failRead?.(new HostError("cancelled", "Reading from TIA Portal was cancelled."));
        }
        return Promise.resolve({ cancelled: cancelCompletesRead } as T);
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
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
});

function render(onRead: (value: TiaRead) => void = () => undefined): void {
  flushSync(() =>
    root.render(
      <ReadFromTia transport={transport} disabled={false} onRead={onRead} />,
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
    "host.tia.listPortals",
    "host.tia.attach",
    "host.tia.listScreens",
  ]);
  expect(calls[1]?.params).toEqual({ processId: 42 });
  expect(calls[1]?.options?.timeoutMs).toBeNull();
  expect(calls[2]?.params).toEqual({ device: "Panel_A" });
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
  expect(calls.find((call) => call.method === "host.tia.cancelRead")?.params).toEqual({
    requestId: calls.find((call) => call.method === "host.tia.read")?.options?.requestId,
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button(/Read whole device/).disabled).toBe(false);
});

it("keeps departed views from opening a workspace after a late success", async () => {
  const onRead = vi.fn();
  const onBusyChange = vi.fn();
  cancelCompletesRead = false;
  flushSync(() => root.render(
    <ReadFromTia transport={transport} disabled={false} onRead={onRead} onBusyChange={onBusyChange} />,
  ));
  flushSync(() => button(/^Read from TIA Portal$/).click());
  await vi.waitFor(() => expect(button(/Read whole device/).disabled).toBe(false));
  flushSync(() => button(/Read whole device/).click());
  expect(onBusyChange).toHaveBeenLastCalledWith(true);
  const pending = calls.find((call) => call.method === "host.tia.read");
  expect(pending?.options?.requestId).toBeTruthy();

  flushSync(() => root.render(null));
  expect(calls.find((call) => call.method === "host.tia.cancelRead")?.params).toEqual({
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
  await vi.waitFor(() => expect(container.textContent).toContain("Read cancelled."));
  expect(calls.filter((call) => call.method === "host.tia.cancelRead")).toHaveLength(2);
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
  expect(calls.map((call) => call.method)).toEqual(["host.tia.listPortals"]);
  const select = container.querySelector<HTMLSelectElement>("#tia-portal")!;
  expect(select.textContent).toContain("Other.ap21_1");

  flushSync(() => {
    select.value = "43";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  flushSync(() => button(/Connect/).click());

  await vi.waitFor(() => expect(calls[1]?.params).toEqual({ processId: 43 }));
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
