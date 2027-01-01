// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeFaceplate, type RawProperties, type RenderItem } from "../src/render/normalize";
import { BasicControls } from "../src/render/view/BasicControls";

function control(type: string, properties: RawProperties = {}): RenderItem {
  const { items } = normalizeFaceplate({
    faceplate: { properties: { Width: 640, Height: 480 } },
    screenItems: [{ elementId: 1, type, properties: { Width: 160, Height: 320, ...properties } }],
  }, "Demo", "faceplates/Demo/definition.json", ["en-US"]);
  return items[0]!;
}

describe("screen controls", () => {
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
    vi.useRealTimers();
  });

  it("uses a bound toggle value and leaves rejected writes unchanged", () => {
    const item = { ...control("HmiToggleSwitch", { IsAlternateState: false }), bindingResults: {
      IsAlternateState: { status: "resolved", value: true, message: "Tag" },
    } } satisfies RenderItem;
    const writeToggle = vi.fn(() => false);
    act(() => root.render(<BasicControls item={item} running={false} writeToggle={writeToggle} />));
    const button = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(button().disabled).toBe(true);

    act(() => root.render(<BasicControls item={item} running writeToggle={writeToggle} />));
    expect(button().getAttribute("aria-checked")).toBe("true");
    act(() => button().click());
    expect(writeToggle).toHaveBeenCalledWith(false);
    expect(button().getAttribute("aria-checked")).toBe("true");
  });

  it("applies a script write to Enabled over an earlier binding value", () => {
    const base = control("HmiToggleSwitch");
    const item = {
      ...base,
      effective: { ...base.effective, Enabled: false },
      provenance: { ...base.provenance, Enabled: "script" },
      bindingResults: { Enabled: { status: "resolved", value: true, message: "Tag" } },
    } satisfies RenderItem;
    act(() => root.render(<BasicControls item={item} running />));
    expect(host.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
  });

  it("reports only committed toggle transitions while running, including externally changed bindings", () => {
    const base = control("HmiToggleSwitch");
    const onToggleChanged = vi.fn();
    const writeToggle = vi.fn(() => false);
    const paint = (value: boolean, running = true) => {
      const item: RenderItem = { ...base, bindingResults: {
        IsAlternateState: { status: "resolved", value, message: "Tag" },
      } };
      act(() => root.render(<BasicControls item={item} running={running} writeToggle={writeToggle}
        onToggleChanged={onToggleChanged} />));
    };
    paint(false, false);
    paint(true);
    const click = () => act(() => host.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    click();
    writeToggle.mockReturnValue(true);
    click();
    paint(true);
    expect(onToggleChanged).not.toHaveBeenCalled();
    paint(false);
    paint(false);
    paint(true);
    paint(false, false);
    paint(false);
    expect(onToggleChanged.mock.calls).toEqual([[false], [true]]);
  });

  it("renders the normalized label and graphic for each toggle state", () => {
    const item = control("HmiToggleSwitch", {
      Text: { "en-US": "Stopped", "pl-PL": "Zatrzymany" },
      AlternateText: { "en-US": "Started", "pl-PL": "Uruchomiony" },
      Graphic: "GraphicCollection.Stopped", AlternateGraphic: "GraphicCollection.Started",
    });
    act(() => root.render(<BasicControls item={item} language="pl-PL" running
      renderToggleGraphic={({ name }) => <i>{name}</i>} />));
    const button = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(button.getAttribute("aria-label")).toBe("Zatrzymany");
    expect(button.querySelector("i")?.textContent).toBe("GraphicCollection.Stopped");
    act(() => button.click());
    expect(button.getAttribute("aria-label")).toBe("Uruchomiony");
    expect(button.querySelector("i")?.textContent).toBe("GraphicCollection.Started");
  });

  it("keeps local checkbox selections independent and uses the selected language", () => {
    const item: RenderItem = {
      ...control("HmiCheckBoxGroup", { SelectionItems: {
        First: { ObjectType: "HmiSelectionItemPart", IsSelected: true, Text: "TextLibrary.Text_1" },
        Second: { ObjectType: "HmiSelectionItemPart", Text: "TextLibrary.Text_2" },
      } }),
      controlTexts: { First: { "en-US": "First", "de-DE": "Erste" }, Second: { "de-DE": "Zweite" } },
    };
    act(() => root.render(<BasicControls item={item} language="de-DE" running />));
    const [first, second] = host.querySelectorAll<HTMLButtonElement>('[role="checkbox"]');
    expect(first?.textContent).toContain("Erste");
    expect(second?.textContent).toBe("Zweite");
    act(() => second?.click());
    expect(first?.getAttribute("aria-checked")).toBe("true");
    expect(second?.getAttribute("aria-checked")).toBe("true");
  });

  it("allows keyboard changes for an unbound slider in Run within its straight scale range", () => {
    const item = control("HmiSlider", { ProcessValue: 3, StraightScale: { BeginValue: 0, EndValue: 5 } });
    const thumb = () => host.querySelector<HTMLElement>('[role="slider"]')!;
    const key = (name: string) => act(() => {
      thumb().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: name }));
    });
    act(() => root.render(<BasicControls item={item} running={false} />));
    expect(thumb().getAttribute("aria-disabled")).toBe("true");
    key("ArrowUp");
    expect(thumb().getAttribute("aria-valuenow")).toBe("3");
    act(() => root.render(<BasicControls item={item} running />));
    key("ArrowUp");
    expect(thumb().getAttribute("aria-valuenow")).toBe("4");
    key("End");
    key("ArrowUp");
    expect(thumb().getAttribute("aria-valuenow")).toBe("5");
  });

  it("cancels a captured slider once at the native edge and ignores motion back inside", () => {
    host.dataset.renderScreen = "Main";
    host.getBoundingClientRect = () => new DOMRect(10, 20, 200, 300);
    const item = control("HmiSlider", { ProcessValue: 3, StraightScale: { BeginValue: 0, EndValue: 5 } });
    act(() => root.render(<BasicControls item={item} running />));
    const thumb = host.querySelector<HTMLElement>('[role="slider"]')!;
    const matrix = vi.fn(() => ({ inverse: () => ({}) }));
    Object.defineProperty(host.querySelector("svg")!, "getScreenCTM", { value: matrix });
    vi.stubGlobal("DOMPoint", class {
      readonly x: number;
      readonly y: number;
      constructor(x: number, y: number) { this.x = x; this.y = y; }
      matrixTransform() { return this; }
    });
    const capture = thumb.setPointerCapture = vi.fn();
    const release = thumb.releasePointerCapture = vi.fn();
    thumb.hasPointerCapture = () => capture.mock.calls.length > release.mock.calls.length;
    function pointer(type: string, clientX: number) {
      act(() => { thumb.dispatchEvent(new PointerEvent(type, {
        bubbles: true, button: 0, pointerId: 7, clientX, clientY: 100,
      })); });
    }
    pointer("pointerdown", 210);
    expect(matrix).not.toHaveBeenCalled();
    pointer("pointerdown", 209);
    expect(capture).toHaveBeenCalledWith(7);
    pointer("pointermove", 210);
    pointer("pointermove", 110);
    pointer("pointerup", 110);
    expect(release).toHaveBeenCalledExactlyOnceWith(7);
    expect(matrix).toHaveBeenCalledTimes(1);
    expect(thumb.getAttribute("aria-valuenow")).toBe("3");
    pointer("pointerdown", 50);
    pointer("pointercancel", 50);
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("removes a slider thumb from keyboard input after a local change moves it outside", () => {
    host.dataset.renderScreen = "Main";
    host.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100);
    const item = control("HmiSlider", { ProcessValue: 3, StraightScale: { BeginValue: 0, EndValue: 5 } });
    act(() => root.render(<BasicControls item={item} running />));
    const thumb = host.querySelector<HTMLElement>('[role="slider"]')!;
    thumb.getBoundingClientRect = () => new DOMRect(thumb.ariaValueNow === "5" ? 110 : 20, 0, 10, 10);
    const press = (key: string) => act(() => {
      thumb.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key }));
    });
    press("End");
    expect(thumb.inert).toBe(true);
    press("Home");
    expect(thumb.ariaValueNow).toBe("5");
  });

  it("shows a resolved bar value in the captured default scale", () => {
    const item = { ...control("HmiBar"), bindingResults: {
      ProcessValue: { status: "resolved", value: 37, message: "Tag" },
    } } satisfies RenderItem;
    act(() => root.render(<BasicControls item={item} running />));
    const meter = host.querySelector('[role="meter"]');
    expect(meter?.getAttribute("aria-valuemax")).toBe("50");
    expect(meter?.getAttribute("aria-valuenow")).toBe("37");
  });

  it("updates the hands in Run and freezes them in Inspect", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 20, 12, 0, 0));
    const item = control("HmiClock", { ShowSeconds: true });
    const seconds = () => [...host.querySelectorAll("line[transform]")].at(-1)?.getAttribute("transform");
    const advance = () => act(() => { vi.advanceTimersByTime(1000); });
    act(() => root.render(<BasicControls item={item} running={false} />));
    const frozen = seconds();
    expect(frozen).toBe("rotate(0 160 160)");
    advance();
    expect(seconds()).toBe(frozen);

    act(() => root.render(<BasicControls item={item} running />));
    const live = seconds();
    advance();
    expect(seconds()).not.toBe(live);
  });
});
