// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import { acceptsOperatorFocus, acceptsOperatorPoint, guardOperatorInput } from "../src/render/view/operatorBoundary";

function box(parent: HTMLElement | null, rect: DOMRect) {
  const element = document.createElement("div");
  element.getBoundingClientRect = () => rect;
  parent?.append(element);
  return element;
}

describe("operator input within the painted screen", () => {
  it("uses fractional client coordinates and half-open edges without rounding to authored units", () => {
    const screen = box(null, new DOMRect(10.25, 20.5, 75.5, 80.25));
    screen.dataset.renderScreen = "Main";
    const item = box(screen, new DOMRect(75, 96, 25, 10));
    item.dataset.renderItem = "Button";
    const accepts = (clientX: number, clientY: number) => acceptsOperatorPoint(item, { clientX, clientY });
    expect(accepts(10.25, 20.5)).toBe(true);
    expect(accepts(10.249, 21)).toBe(false);
    expect(accepts(11, 20.499)).toBe(false);
    expect(accepts(85.749, 100.749)).toBe(true);
    expect(accepts(85.75, 97)).toBe(false);
    expect(accepts(76, 100.75)).toBe(false);
    expect(acceptsOperatorFocus(item)).toBe(true);
    item.getBoundingClientRect = () => new DOMRect(85.75, 96, 25, 10);
    expect(acceptsOperatorFocus(item)).toBe(false);
  });

  it("inspects exterior presses and suppresses wheel, context and compatibility clicks before controls", () => {
    const root = box(null, new DOMRect(25, 50, 100, 100));
    root.dataset.renderScreen = "Main";
    const item = box(root, new DOMRect(100, 50, 50, 50));
    item.dataset.renderItem = "Start";
    const inspect = vi.fn();
    const handle = vi.fn();
    const uninstall = guardOperatorInput(root, inspect);
    for (const type of ["wheel", "contextmenu", "pointerdown", "mousedown", "click"]) item.addEventListener(type, handle);
    const outside = { bubbles: true, cancelable: true, clientX: 125, clientY: 75, detail: 1 };
    const inside = { ...outside, clientX: 124 };
    expect(item.dispatchEvent(new WheelEvent("wheel", outside))).toBe(false);
    expect(item.dispatchEvent(new MouseEvent("contextmenu", outside))).toBe(false);
    expect(item.dispatchEvent(new PointerEvent("pointerdown", outside))).toBe(false);
    expect(item.dispatchEvent(new MouseEvent("mousedown", outside))).toBe(false);
    expect(item.dispatchEvent(new MouseEvent("click", inside))).toBe(false);
    expect(inspect).toHaveBeenCalledExactlyOnceWith("Start");
    expect(handle).not.toHaveBeenCalled();
    expect(item.dispatchEvent(new PointerEvent("pointerdown", inside))).toBe(true);
    expect(item.dispatchEvent(new MouseEvent("click", inside))).toBe(true);
    expect(handle).toHaveBeenCalledTimes(2);
    uninstall();
    expect(item.dispatchEvent(new WheelEvent("wheel", outside))).toBe(true);
  });

  it("intersects nested content with both the host window and its embedded native screen", () => {
    const screen = box(null, new DOMRect(0, 0, 100, 100));
    screen.dataset.renderScreen = "Main";
    const frame = box(screen, new DOMRect(20, 10, 50, 50));
    frame.className = "render-embed";
    const nested = box(frame, new DOMRect(10, 20, 50, 50));
    nested.dataset.renderEmbed = "Child";
    const item = box(nested, new DOMRect(15, 20, 5, 5));
    item.dataset.renderItem = "Field";
    const accepts = (clientX: number, clientY: number) => acceptsOperatorPoint(item, { clientX, clientY });
    expect(accepts(18, 22)).toBe(false);
    expect(accepts(25, 18)).toBe(false);
    expect(accepts(20, 20)).toBe(true);
    expect(accepts(60, 35)).toBe(false);
    expect(accepts(35, 60)).toBe(false);
    expect(acceptsOperatorFocus(item)).toBe(false);
    item.getBoundingClientRect = () => new DOMRect(16, 20, 5, 5);
    expect(acceptsOperatorFocus(item)).toBe(true);
    frame.getBoundingClientRect = () => new DOMRect(20, 10, 0, 50);
    expect(acceptsOperatorFocus(item)).toBe(false);
    expect(accepts(25, 30)).toBe(false);
  });
});
