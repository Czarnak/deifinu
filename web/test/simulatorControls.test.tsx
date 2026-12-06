// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { SimulatorControls, SimulatorWriteLog } from "../src/components/SimulatorControls";
import { TagStore } from "../src/render/bindings/tagStore";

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
    expect(host.querySelector("details")?.textContent).toContain("InputFinished scripts are deferred to M4.");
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

it("downloads a scenario whose values reproduce the current state from start values", async () => {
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
    tags: [{ name: "Speed", dataType: "Int", startValue: "3", members: [] }],
  }]);
  const scope = store.screenScope("source/Station/Panel/Screens/Controls.screen.hmi.yml");
  const ref = { scope, path: "Speed" };
  store.write(ref, 22);

  try {
    act(() => root.render(<SimulatorControls store={store} scope={scope} schemaVersion="0.3" scenarios={[]} />));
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
    expect(JSON.parse(saved)).toEqual({ schemaVersion: "0.3", name: "Night shift", values: { Speed: 22 } });
    act(() => store.reset());
    expect(store.read(ref)?.value).toBe(3);
    const { values } = JSON.parse(saved) as { values: { Speed: number } };
    act(() => expect(store.applyScenario(scope, values)).toEqual({ ok: true }));
    expect(store.read(ref)?.value).toBe(22);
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
