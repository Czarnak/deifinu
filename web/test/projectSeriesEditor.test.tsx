// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorObject } from "../src/components/ProjectObjectTools";
import { ProjectSeriesEditor } from "../src/components/ProjectSeriesEditor";
import type { DuplicateSeriesOperation, SeriesPreviewRow } from "../src/editor/itemSeries";

const object: EditorObject = {
  target: { item: "Motor01", layer: "Layer_0" },
  parent: "Layer_0",
  depth: 0,
  node: {
    id: "Layer_0/Motor01",
    name: "Motor01",
    objectType: "HmiGroup",
    kind: "group",
    visible: true,
    faceplateType: null,
    properties: {},
    geometry: null,
    children: [],
  },
};

const previewRows: readonly SeriesPreviewRow[] = [
  {
    index: 2, name: "Motor02", children: ["Motor02_Indicator"], dx: 80, dy: 0,
    tags: [{ item: "Motor02_Indicator", from: "Motor01Run", to: "Motor02Run" }],
  },
  {
    index: 3, name: "Motor03", children: ["Motor03_Indicator"], dx: 160, dy: 0,
    tags: [{ item: "Motor03_Indicator", from: "Motor01Run", to: "Motor03Run" }],
  },
];

type Preview = (operation: DuplicateSeriesOperation) => Promise<readonly SeriesPreviewRow[]>;
type Apply = (operation: DuplicateSeriesOperation, onDone?: () => void) => void;

describe("duplicate as series panel", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  function show(onPreview: Preview, onApply: Apply) {
    act(() => root.render(<ProjectSeriesEditor object={object} onPreview={onPreview} onApply={onApply} disabled={false} />));
    host.querySelector("details")!.open = true;
  }

  function button(label: string) {
    return [...host.querySelectorAll("button")].find((element) =>
      (element.getAttribute("aria-label") ?? element.textContent) === label)!;
  }

  function input(label: string) {
    return [...host.querySelectorAll("label")].find((element) =>
      element.textContent?.trim() === label)!.querySelector("input")!;
  }

  function enter(label: string, value: string) {
    const field = input(label);
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("shows generated child names and tag replacements before submitting the previewed operation", async () => {
    const preview = vi.fn<Preview>().mockResolvedValue(previewRows);
    const apply = vi.fn<Apply>();
    show(preview, apply);
    expect(input("Object name pattern").value).toBe("Motor{n}");
    expect(input("Start number").value).toBe("2");
    expect(input("Minimum digits").value).toBe("2");
    expect(button("Apply series").disabled).toBe(true);

    enter("Copies", "2");
    act(() => button("Add tag rule").click());
    enter("Source tag", "Motor01Run");
    enter("Replacement pattern", "Motor{n}Run");
    await act(() => {
      button("Preview series").click();
      return Promise.resolve();
    });

    expect(host.querySelector("table")?.textContent).toContain("Motor02_Indicator");
    expect(host.querySelector("table")?.textContent).toContain("Motor01Run → Motor03Run");
    expect(button("Apply series").disabled).toBe(false);
    const sent = preview.mock.calls[0]?.[0];
    expect(sent).toMatchObject({
      op: "duplicateSeries", item: "Motor01", layer: "Layer_0", namePattern: "Motor{n}",
      start: 2, count: 2, padding: 2, tagRules: [{ from: "Motor01Run", pattern: "Motor{n}Run" }],
    });
    act(() => button("Apply series").click());
    expect(apply.mock.calls[0]?.[0]).toBe(sent);
    expect(button("Apply series").disabled).toBe(true);
  });

  it("ignores an obsolete asynchronous result and invalidates a preview when its project revision changes", async () => {
    let finish!: (rows: readonly SeriesPreviewRow[]) => void;
    const pending = new Promise<readonly SeriesPreviewRow[]>((resolve) => { finish = resolve; });
    const preview = vi.fn<Preview>().mockImplementationOnce(() => pending).mockResolvedValueOnce(previewRows);
    const apply = vi.fn<Apply>();
    show(preview, apply);
    act(() => button("Preview series").click());
    enter("Copies", "2");
    await act(() => {
      button("Preview series").click();
      return Promise.resolve();
    });
    await act(() => {
      finish([{ index: 1, name: "Stale", dx: 0, dy: 0, tags: [] }]);
      return pending;
    });
    expect(host.querySelector("table")?.textContent).toContain("Motor03");
    expect(host.querySelector("table")?.textContent).not.toContain("Stale");
    expect(button("Apply series").disabled).toBe(false);

    show(vi.fn<Preview>().mockResolvedValue(previewRows), apply);
    expect(host.querySelector("table")).toBeNull();
    expect(button("Apply series").disabled).toBe(true);
    expect(apply).not.toHaveBeenCalled();
  });
});
