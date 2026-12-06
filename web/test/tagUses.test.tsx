// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { TagUses } from "../src/components/TagUses";
import type { TagUse } from "../src/components/TagUses";

const tag = { scope: "demo", path: "Status.Enabled" };

function mountUses(uses: readonly TagUse[]) {
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  const onSelect = vi.fn();
  const onClose = vi.fn();
  flushSync(() => root.render(<TagUses tag={tag} uses={uses} onSelect={onSelect} onClose={onClose} />));
  return {
    mount, onSelect, onClose,
    close: () => {
      root.unmount();
      mount.remove();
    },
  };
}

describe("TagUses", () => {
  it("groups matching items across screens and returns the selected location", () => {
    const uses = [
      { screenPath: "screens/overview", screenName: "Overview", id: "1", name: "Status lamp" },
      { screenPath: "screens/overview", screenName: "Overview", id: "2", name: "Pump faceplate" },
      { screenPath: "screens/detail", screenName: "Detail", id: "1", name: "Status lamp" },
    ];
    const { mount, onSelect, close } = mountUses(uses);
    try {
      const headings = [...mount.querySelectorAll("h5")].map((heading) => heading.textContent);
      expect(headings).toEqual(["Overview", "Detail"]);
      const lamps = [...mount.querySelectorAll("button")].filter((button) => button.textContent === "Status lamp");
      expect(lamps).toHaveLength(2);
      flushSync(() => lamps[1]?.click());
      expect(onSelect).toHaveBeenCalledWith(uses[2]);
    } finally {
      close();
    }
  });

  it("shows an empty state and can be dismissed", () => {
    const { mount, onClose, close } = mountUses([]);
    try {
      expect(mount.textContent).toContain("Status.Enabled");
      expect(mount.textContent).toContain("No screen items use this tag.");
      const button = [...mount.querySelectorAll("button")].find((item) => item.textContent === "Close");
      flushSync(() => button?.click());
      expect(onClose).toHaveBeenCalledOnce();
    } finally {
      close();
    }
  });
});
