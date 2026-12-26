// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SimulatorControls, SimulatorWriteLog } from "../src/components/SimulatorControls";
import { scenarioInstanceScope, TagStore } from "../src/render/bindings/tagStore";
import type { ScenarioReplay } from "../src/render/view/scenarioReplay";
import { validateScenarioFile } from "../src/schema/validate";

it("pages through retained writes newest first as earlier records are evicted", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const store = new TagStore([{ path: "Synthetic.hmi.yml", name: "Synthetic",
    tags: [{ name: "Speed", dataType: "Int", members: [] }] }]);
  const ref = { scope: "", path: "Speed" };
  try {
    for (let value = 1; value <= 2_005; value++) store.write(ref, value);
    act(() => root.render(<SimulatorWriteLog store={store} />));
    const values = () => [...host.querySelectorAll("tbody tr")].map((row) => row.querySelectorAll("td")[2]?.textContent);
    expect(host.querySelector("summary")?.textContent).toBe("Write log (2000)");
    expect(values()).toHaveLength(100);
    expect(values()[0]).toBe("2005");
    act(() => host.querySelector("button")?.click());
    expect(values()).toHaveLength(200);
    expect(values().at(-1)).toBe("1806");
    act(() => { store.write(ref, 2_006); });
    expect(values()[0]).toBe("2006");
    expect(values().at(-1)).toBe("1807");
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it("applies and reapplies a scenario, shows I/O writes, and resets the current values", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const store = new TagStore([{
    path: "source/Station/Panel/HMI tags/Demo.tagtable.hmi.yml",
    name: "Synthetic",
    tags: [{ name: "Speed", dataType: "Int", startValue: "3", members: [] }],
  }]);
  const scope = store.screenScope("source/Station/Panel/Screens/Controls.screen.hmi.yml");
  const ref = { scope, path: "Speed" };

  try {
    act(() => root.render(<>
      <SimulatorControls store={store} scope={scope} schemaVersion="0.3" lastUpdateMs={1.42} scenarios={[{
        path: "scenarios/faulted.json",
        scenario: { schemaVersion: "0.3", name: "Faulted", values: { Speed: 11 } },
      }]} />
      <SimulatorWriteLog store={store} />
    </>));
    const select = host.querySelector("select")!;
    const apply = () => act(() => {
      select.value = "scenarios/faulted.json";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });

    apply();
    expect(store.read(ref)?.value).toBe(11);
    expect(select.selectedOptions[0]?.textContent).toBe("Faulted");
    expect(host.querySelector("output")?.textContent).toBe("Last update 1.4 ms");
    expect(host.querySelector("summary")?.textContent).toBe("Write log (1)");

    act(() => { store.write(ref, 8, "io-field"); });
    expect(select.value).toBe("");
    const cells = [...host.querySelectorAll("tbody tr:first-child td")].map((cell) => cell.textContent);
    expect(cells.slice(1)).toEqual(["11", "8", "I/O field"]);
    apply();
    expect(store.read(ref)?.value).toBe(11);

    act(() => host.querySelector("button")?.click());
    expect(store.read(ref)?.value).toBe(3);
    expect(select.value).toBe("");
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

it.each([
  ["0.1", "0.1", undefined],
  ["0.2", "0.2", undefined],
  ["0.3", "0.3", undefined],
  ["0.4", "0.4", undefined],
  ["0.5", "0.4", undefined],
  ["0.5", "0.6", { name: "Operator", roles: ["Start"] }],
  ["0.5", "0.6", { name: "", roles: [] }],
] as const)("downloads version %s bundle values as scenario %s (identity: %j)", async (bundleVersion, scenarioVersion, user) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const createObjectURL = vi.fn<(blob: Blob) => string>(() => "blob:scenario");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL = createObjectURL;
    static override revokeObjectURL = revokeObjectURL;
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    expect(this.download).toBe("night-shift.json");
  });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const store = new TagStore([{
    path: "source/Station/Panel/HMI tags/Demo.tagtable.hmi.yml",
    name: "Synthetic",
    tags: [{ name: "Speed", dataType: "Int", startValue: "3", members: [] },
      { name: "Bit", dataType: "Bool", members: [] }],
  }]);
  const scope = store.screenScope("source/Station/Panel/Screens/Controls.screen.hmi.yml");
  const ref = { scope, path: "Speed" };
  store.write(ref, 22);
  store.write({ scope, path: "Bit" }, false);
  store.setSimulatedUser(user);

  try {
    act(() => root.render(<SimulatorControls store={store} scope={scope} schemaVersion={bundleVersion} scenarios={[]} />));
    const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "Save scenario");
    act(() => save?.click());
    const input = host.querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Night shift");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const download = host.querySelector<HTMLButtonElement>("button[type=submit]")!;
    expect(download.disabled).toBe(false);
    act(() => download.click());
    expect(click).toHaveBeenCalledOnce();
    const blob = createObjectURL.mock.calls[0]?.[0];
    expect(blob?.type).toBe("application/json");
    const saved = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("Expected scenario text."));
      };
      reader.onerror = reject;
      reader.readAsText(blob!);
    });
    const validated = validateScenarioFile(JSON.parse(saved));
    if (!validated.ok) throw new Error(validated.errors.join("\n"));
    expect(validated.value).toEqual({
      schemaVersion: scenarioVersion, name: "Night shift", values: { Speed: 22, Bit: false }, ...(user && { user }),
    });
    act(() => store.reset());
    expect(store.read(ref)?.value).toBe(3);
    const speed = validated.value.values.Speed;
    if (typeof speed !== "number") throw new Error("Expected the saved Speed value.");
    act(() => expect(store.applyScenario(scope, { Speed: speed }, [], [], validated.value.user)).toEqual({ ok: true }));
    expect(store.read(ref)?.value).toBe(22);
    expect(store.simulatedUser).toEqual(user);
    vi.runAllTimers();
    expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith("blob:scenario");
  } finally {
    act(() => root.unmount());
    host.remove();
    click.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("downloads a guarded 0.5 snapshot after collecting the active device's instance values", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const createObjectURL = vi.fn<(blob: Blob) => string>(() => "blob:instance-scenario");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static override createObjectURL = createObjectURL;
    static override revokeObjectURL = revokeObjectURL;
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const store = new TagStore([]);
  const address = { rootScreen: "Station/Panel/Screens/Home.screen.hmi.yml",
    route: [{ itemId: "7", targetPath: "faceplates/Drive/definition.json" }] };
  const scope = store.screenScope(address.rootScreen);
  const instance = scenarioInstanceScope(address);
  store.registerInstance(instance, [{ name: "Count", dataType: "ChromDataType_Int" }], scope, {}, address);
  expect(store.write({ scope: instance, path: "Count" }, 42).ok).toBe(true);
  const saveSnapshot = vi.fn<ScenarioReplay["save"]>(() => Promise.resolve({
    ok: true, warning: "Skipped 1 faceplate placement in windows targeting another HMI device.",
    scenario: {
      schemaVersion: "0.5", name: "Guarded", values: {}, instances: [{
        ...address, route: [address.route[0]!], values: { Count: 42 },
        contentHashes: { "screens/Home.json": "a".repeat(64), "faceplates/Drive/definition.json": "b".repeat(64) },
      }],
    },
  }));
  const replay: ScenarioReplay = {
    save: saveSnapshot,
    apply: vi.fn<ScenarioReplay["apply"]>(() => Promise.resolve({ ok: true })),
  };
  try {
    act(() => root.render(<SimulatorControls store={store} scope={scope} schemaVersion="0.5"
      scenarioReplay={replay} scenarios={[]} />));
    const save = [...host.querySelectorAll("button")].find((button) => button.textContent === "Save scenario");
    act(() => save?.click());
    const input = host.querySelector("input")!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Guarded");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>("button[type=submit]")?.click();
      await Promise.resolve();
    });
    expect(saveSnapshot).toHaveBeenCalledExactlyOnceWith(scope, "Guarded", "0.5", [{ ...address, values: { Count: 42 } }]);
    expect(click).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Skipped 1 faceplate placement");
    const blob = createObjectURL.mock.calls[0]?.[0];
    expect(blob?.type).toBe("application/json");
    const downloaded = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") resolve(reader.result);
        else reject(new Error("Expected scenario text."));
      };
      reader.onerror = reject;
      reader.readAsText(blob!);
    });
    const validated = validateScenarioFile(JSON.parse(downloaded));
    if (!validated.ok) throw new Error(validated.errors.join("\n"));
    expect(validated.value).toMatchObject({ schemaVersion: "0.5", instances: [{ values: { Count: 42 } }] });
    vi.runAllTimers();
  } finally {
    act(() => root.unmount());
    host.remove();
    click.mockRestore();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
