// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ControlEventInputs } from "../src/components/ControlEventInputs";

describe("simulator inputs for external control events", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("only offers supported active events and sends validated typed command arguments", () => {
    const simulate = vi.fn(() => true);
    const paint = (type: string, enabled: boolean) => act(() => root.render(
      <ControlEventInputs objectType={type} itemName="Alarm list"
        canSimulate={event => enabled && event === "CommandFired"} simulate={simulate} />,
    ));
    paint("HmiAlarmControl", false);
    expect(host.querySelector("button")).toBeNull();
    paint("HmiRectangle", true);
    expect(host.querySelector("button")).toBeNull();
    paint("HmiAlarmControl", true);
    expect(host.querySelectorAll("option")).toHaveLength(1);
    const id = host.querySelector<HTMLInputElement>('input[type="number"]')!;
    const custom = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const button = host.querySelector("button")!;
    const enter = (value: string) => act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(id, value);
      id.dispatchEvent(new Event("input", { bubbles: true }));
    });
    for (const invalid of ["", "1.5", "2147483648", "-2147483649"]) {
      enter(invalid);
      expect(button.disabled).toBe(true);
    }
    expect(simulate).not.toHaveBeenCalled();
    enter("-2147483648");
    act(() => custom.click());
    act(() => button.click());
    expect(simulate).toHaveBeenCalledExactlyOnceWith("CommandFired", [-2147483648, true]);
  });

  it("exposes explicit media stimuli and reports a stale or busy session", () => {
    const simulate = vi.fn(() => false);
    act(() => root.render(<ControlEventInputs objectType="HmiMediaControl" itemName="Video"
      canSimulate={event => event === "Paused"} simulate={simulate} />));
    act(() => host.querySelector("button")!.click());
    expect(simulate).toHaveBeenCalledExactlyOnceWith("Paused", []);
    expect(host.querySelector('[role="status"]')?.textContent).toContain("not sent");
  });
});
