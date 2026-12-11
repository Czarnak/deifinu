// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RenderViewport } from "../src/components/RenderViewport";
import { ScriptPopupLayer, type ScriptPopupSurface } from "../src/components/ScriptPopupLayer";
import type { RenderScreen } from "../src/render/normalize";
import { buildViewScene } from "../src/render/view";

it("keeps a comparison screenshot local and releases its object URL when removed", () => {
  const createObjectURL = vi.fn(() => "blob:local-screenshot");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);

  try {
    flushSync(() => root.render(
      <RenderViewport width={200} height={100} overlay={null} foreground={<div data-popup-test />}>
        <div>Screen</div>
      </RenderViewport>,
    ));
    const picker = mount.querySelector<HTMLInputElement>("input[type=file]");
    if (!picker) throw new Error("Missing screenshot picker.");
    const screenshot = new File(["local"], "screen.png", { type: "image/png" });
    Object.defineProperty(picker, "files", { value: [screenshot] });
    flushSync(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(createObjectURL).toHaveBeenCalledWith(screenshot);
    expect(mount.querySelector("img")?.getAttribute("src")).toBe("blob:local-screenshot");
    expect(mount.querySelector<HTMLElement>(".screen-inspector__render-content")?.style.opacity).toBe("0.5");
    const foreground = mount.querySelector("[data-popup-test]");
    expect(foreground?.parentElement).toBe(mount.querySelector(".screen-inspector__render-pixels"));
    expect(foreground?.closest(".screen-inspector__render-content")).toBeNull();

    const remove = Array.from(mount.querySelectorAll("button")).find((button) =>
      button.textContent === "Remove screenshot"
    );
    if (!remove) throw new Error("Missing screenshot removal button.");
    flushSync(() => remove.click());
    expect(mount.querySelector("img")).toBeNull();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:local-screenshot");
  } finally {
    root.unmount();
    mount.remove();
    vi.unstubAllGlobals();
  }
});

it("renders independent pop-ups at logical positions and closes only the requested one", () => {
  const screen: RenderScreen = {
    id: "details", name: "Details", sourcePath: "details.screen.hmi.yml", width: 120, height: 80,
    background: "#fff", languages: ["en-US"], items: [], provenance: {},
  };
  const scene = buildViewScene(screen, { screens: [screen], faceplates: new Map() }, new Map());
  const canvas = { scene, language: "en-US", selection: null, selectItem: vi.fn() };
  const popups: readonly ScriptPopupSurface[] = [
    { key: "first", caption: "Readings", left: 20, top: 35, hideCloseButton: false, canvas },
    { key: "second", caption: "", left: 60, top: 15, hideCloseButton: true, canvas },
  ];
  const onClose = vi.fn();
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  try {
    flushSync(() => root.render(<ScriptPopupLayer popups={popups} onClose={onClose} />));
    const first = mount.querySelector<HTMLElement>('[data-script-popup="first"]')!;
    const second = mount.querySelector<HTMLElement>('[data-script-popup="second"]')!;
    expect([first.style.left, first.style.top, first.style.width]).toEqual(["20px", "35px", "120px"]);
    expect(first.getAttribute("aria-label")).toBe("Readings");
    expect(second.getAttribute("aria-label")).toBe("Details");
    expect(mount.querySelectorAll('[data-script-popup] [data-render-screen="details"]')).toHaveLength(2);
    expect(second.querySelector("button")).toBeNull();
    expect(second.querySelector(".script-popup__bar")).toBeNull();
    const close = first.querySelector<HTMLButtonElement>('[aria-label="Close pop-up Readings"]')!;
    flushSync(() => close.click());
    expect(onClose).toHaveBeenCalledExactlyOnceWith("first");
  } finally {
    root.unmount();
    mount.remove();
  }
});
