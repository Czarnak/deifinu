// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { RenderViewport } from "../src/components/RenderViewport";

it("keeps a comparison screenshot local and releases its object URL when removed", () => {
  const createObjectURL = vi.fn(() => "blob:local-screenshot");
  const revokeObjectURL = vi.fn();
  vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);

  try {
    flushSync(() => root.render(
      <RenderViewport width={200} height={100} overlay={null}><div>Screen</div></RenderViewport>,
    ));
    const picker = mount.querySelector<HTMLInputElement>("input[type=file]");
    if (!picker) throw new Error("Missing screenshot picker.");
    const screenshot = new File(["local"], "screen.png", { type: "image/png" });
    Object.defineProperty(picker, "files", { value: [screenshot] });
    flushSync(() => picker.dispatchEvent(new Event("change", { bubbles: true })));
    expect(createObjectURL).toHaveBeenCalledWith(screenshot);
    expect(mount.querySelector("img")?.getAttribute("src")).toBe("blob:local-screenshot");
    expect(mount.querySelector<HTMLElement>(".screen-inspector__render-content")?.style.opacity).toBe("0.5");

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
