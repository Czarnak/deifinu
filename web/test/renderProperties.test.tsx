// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RenderProperties } from "../src/components/RenderProperties";
import type { TagRef } from "../src/render/bindings/tagStore";
import { normalizeFaceplate } from "../src/render/normalize";
import type { RawProperties, RenderItem, RenderBindingResult } from "../src/render/normalize";

function item(bindingResults: Record<string, RenderBindingResult>, raw: RawProperties = {}): RenderItem {
  const definition = normalizeFaceplate({
    faceplate: { properties: { Width: 40, Height: 20 } },
    screenItems: [{ elementId: 1, type: "HmiButton", properties: { Width: 20, Height: 15 } }],
  }, "Demo", "faceplates/Demo/definition.json", ["en-US"]);
  return { ...definition.items[0]!, raw, bindingResults };
}

describe("live binding inspector", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => { root.unmount(); });
    host.remove();
    vi.unstubAllGlobals();
  });

  it("shows each expression tag's value and opens the canonical screen tag from a faceplate alias", () => {
    const ref = { scope: "demo/panel", path: "Drive.Speed" };
    const enabled = { scope: "demo/panel", path: "Enabled" };
    const onSelectTag = vi.fn<(tag: TagRef) => void>();
    const target = item({
      BackColor: {
        status: "resolved", message: "Expression match", value: "#00ff00", matched: 1,
        reads: [
          { name: "Interface.Speed", dataType: "Int", value: 12, source: "simulated", ref },
          { name: "Enabled", dataType: "Bool", value: true, source: "start", ref: enabled },
        ],
      },
    });
    act(() => { root.render(<RenderProperties item={target} onSelectTag={onSelectTag} />); });
    expect(host.querySelector("summary")?.textContent).toBe("Bindings");
    expect(host.textContent).toContain("Matched row 2");
    expect(host.textContent).toContain("Interface.Speed · Int · Simulated value 12");
    expect(host.textContent).toContain("Enabled · Bool · Start value true");
    expect(host.textContent).toContain("#00ff00");
    const button = [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === "Interface.Speed");
    expect(button).toBeDefined();
    act(() => { button?.click(); });
    expect(onSelectTag).toHaveBeenCalledWith(ref);
  });

  it("shows the matched default and both flash values, updating with the displayed phase", () => {
    const draw = (active: boolean) => {
      act(() => { root.render(<RenderProperties item={item({
        Text: { status: "resolved", message: "No range matched", value: "Idle", matched: "default" },
        BackColor: {
          status: "resolved", message: "Flash", value: active ? "#ff0000" : "#00ff00",
          flash: { rate: "medium", first: "#00ff00", alternate: "#ff0000", active },
        },
      })} />); });
    };
    draw(false);
    const color = [...host.querySelectorAll("dt")].find((term) => term.textContent === "BackColor")?.parentElement;
    expect(host.textContent).toContain("Default");
    expect(color?.textContent).toContain("Flashing, medium");
    expect(color?.textContent).toContain("First value");
    expect(color?.textContent).toContain("Alternate value");
    expect(color?.textContent).toContain("First phase");
    expect(color?.querySelector("pre")?.textContent).toBe('"#00ff00"');
    draw(true);
    expect(color?.textContent).toContain("Alternate phase");
    expect(color?.querySelector("pre")?.textContent).toBe('"#ff0000"');
  });

  it("lists VCI and compiled script handlers by event without exposing script bodies in the binding panel", () => {
    const selected = item({}, {
      events: [{ eventName: null, eventId: "CompiledDown", eventType: "Script", script: "demoCompiledScript()" }],
    });
    act(() => { root.render(<RenderProperties item={selected} />); });
    expect(host.textContent).toContain("CompiledDownScript, not run (M4)");
    expect(host.textContent).not.toContain("demoCompiledScript()");

    act(() => { root.render(<RenderProperties eventSource={{
      EventHandlers: { Down: { ObjectType: "HmiScriptEventHandler", Script: "demoScreenScript()" } },
    }} />); });
    expect(host.textContent).toContain("DownScript, not run (M4)");
    expect(host.textContent).not.toContain("demoScreenScript()");
  });
});
