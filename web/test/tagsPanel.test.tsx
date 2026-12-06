// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { BundleTagTable } from "../src/bundle";
import { TagsPanel } from "../src/components/TagsPanel";
import { TagStore } from "../src/render/bindings/tagStore";

const overview: BundleTagTable = {
  name: "Overview",
  path: "source/Demo/Panel/HMI tags/Overview.tagtable.hmi.yml",
  tags: [
    { name: "Active", dataType: "Bool", members: [] },
    { name: "Speed", dataType: "Int", startValue: "30", members: [] },
    {
      name: "Buffer", dataType: "Array", members: [{
        name: "3", dataType: "Record", members: [{ name: "Count", dataType: "Int", members: [] }],
      }],
    },
  ],
};
const tables = [overview];

function mountTags() {
  const store = new TagStore(tables);
  const scope = store.tableScope(overview.path);
  const mount = document.createElement("div");
  document.body.append(mount);
  const root = createRoot(mount);
  const onWhereUsed = vi.fn();

  function render(selectedPath?: string) {
    flushSync(() => root.render(
      <TagsPanel store={store} tables={tables} scope={scope} onWhereUsed={onWhereUsed}
        selectedTag={selectedPath === undefined ? undefined : { scope, path: selectedPath }} />,
    ));
  }

  render();
  return {
    store, scope, mount, render, onWhereUsed,
    close: () => {
      root.unmount();
      mount.remove();
    },
  };
}

function typeValue(input: HTMLInputElement, value: string) {
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function enter(input: HTMLInputElement) {
  flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
}

describe("TagsPanel", () => {
  it("finds a member by path, writes it, and resets its typed value", () => {
    const { mount, store, scope, close } = mountTags();
    try {
      typeValue(mount.querySelector<HTMLInputElement>('[aria-label="Find tags"]')!, "Buffer[3].Count");
      expect(mount.querySelector('[aria-label="Active"]')).toBeNull();
      const input = mount.querySelector<HTMLInputElement>('[aria-label="Buffer[3].Count"]')!;
      expect(input.value).toBe("0");
      typeValue(input, "250");
      enter(input);
      expect(store.read({ scope, path: "Buffer[3].Count" })?.value).toBe(250);

      flushSync(() => mount.querySelector<HTMLButtonElement>('[aria-label="Reset Buffer[3].Count"]')?.click());
      expect(input.value).toBe("0");
    } finally {
      close();
    }
  });

  it("rejects an out-of-range value, writes a Bool switch, and resets all rows", () => {
    const { mount, store, scope, close } = mountTags();
    try {
      const speed = mount.querySelector<HTMLInputElement>('[aria-label="Speed"]')!;
      typeValue(speed, "70000");
      enter(speed);
      expect(store.read({ scope, path: "Speed" })?.value).toBe(30);
      expect(speed.getAttribute("aria-invalid")).toBe("true");
      expect(mount.querySelector('[role="alert"]')?.textContent?.trim().length).toBeGreaterThan(0);

      const active = mount.querySelector<HTMLInputElement>('[role="switch"][aria-label="Active"]')!;
      flushSync(() => active.click());
      expect(store.read({ scope, path: "Active" })?.value).toBe(true);

      const reset = Array.from(mount.querySelectorAll("button")).find((button) => button.textContent === "Reset all");
      flushSync(() => reset?.click());
      expect(mount.querySelector<HTMLInputElement>('[aria-label="Speed"]')?.value).toBe("30");
      expect(mount.querySelector<HTMLInputElement>('[aria-label="Active"]')?.checked).toBe(false);
    } finally {
      close();
    }
  });

  it("reveals a tag from inspect even when the search excludes it and reports its full reference", () => {
    const { mount, scope, render, onWhereUsed, close } = mountTags();
    try {
      typeValue(mount.querySelector<HTMLInputElement>('[aria-label="Find tags"]')!, "unmatched");
      expect(mount.querySelector('[aria-label="Buffer[3].Count"]')).toBeNull();
      render("Buffer[3].Count");
      const used = mount.querySelector<HTMLButtonElement>('[aria-label="Where used: Buffer[3].Count"]')!;
      flushSync(() => used.click());
      expect(onWhereUsed).toHaveBeenCalledWith({ scope, path: "Buffer[3].Count" });
    } finally {
      close();
    }
  });
});
