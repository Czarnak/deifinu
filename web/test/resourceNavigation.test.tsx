// @vitest-environment jsdom

import { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import { ProjectInternalTags } from "../src/components/ProjectInternalTags";
import type { ProjectSnapshot } from "../src/editor/projectFiles";
import type { ScreenNode, ScreenView } from "../src/generated/types";
import type { Destination } from "../src/language/contracts";
import { resourceJump, type ResourceJump } from "../src/scriptEditing/resourceNavigation";
import { initialDraft, type ScriptTarget } from "../src/scriptEditing/scriptDrafts";

const tagPath = "source/A/HMI tags/Local.hmi.yml";
const sourcePath = "A/Screens/Overview.screen.hmi.yml";
const tagSource = [
  "#Version: 2.0", "#DirectExport", "",
  "TagTables:", "  Local:", "    SimpleTags:", "      Ready:", "        ObjectType: HmiSimpleTag", "        DataType: Bool",
].join("\n");

function draft(target: ScriptTarget) {
  return initialDraft({ target, source: "", version: "", readOnly: false, label: "fixture" });
}
const local = draft({ kind: "event", sourcePath, item: "Pump", layer: "Layer", binding: "Tapped" });
const module = draft({ kind: "global", path: "source/A/Scripts/Operations.hmi.yml" });

function destination(resource: NonNullable<Destination["resource"]>, name: string): Destination {
  return { resource, name, from: 0, to: 0 };
}

function screen(device: string, names: string[] = ["Pump"]): ScreenView {
  const node = (name: string, kind: ScreenNode["kind"], children: ScreenNode[] = []): ScreenNode => ({
    id: name, name, kind, objectType: kind === "item" ? "HmiButton" : kind, properties: {}, geometry: null,
    children, visible: true, faceplateType: null,
  });
  return { name: "Overview", sourcePath: device + "/Screens/Overview.screen.hmi.yml", width: 800, height: 600, diagnostics: [],
    root: node("Overview", "screen", [node("Layer", "layer", [node("Group", "group", names.map(name => node(name, "item")))])]) };
}

function fixture() {
  const table = { name: "Local", path: tagPath, tags: [
    { name: "Ready", dataType: "Bool", members: [] },
    { name: "Connected", dataType: "Bool", metadata: { Connection: "PLC" }, members: [] },
  ] };
  return {
    manifest: { contents: { resources: [tagPath], screens: ["screens/B.json", "screens/A.json"] } },
    entries: new Map([[tagPath, { path: tagPath, read: () => Promise.resolve(tagSource) }]]),
    screens: [screen("B"), screen("A")],
    tagTables: [{ ...table, path: "source/B/HMI tags/Local.hmi.yml" }, table],
  } as unknown as OpenedBundle;
}

describe("script resource navigation", () => {
  it("uses the current device and only resolves items within their owning screen", () => {
    const bundle = fixture();
    const item = destination("item", "pump");
    expect(resourceJump(bundle, module, destination("screen", "Overview"))).toEqual({ panel: "edit", viewPath: "screens/A.json" });
    expect(resourceJump(bundle, local, item)).toEqual({
      panel: "edit", viewPath: "screens/A.json", object: { layer: "Layer", item: "Pump" },
    });
    expect(resourceJump(bundle, module, item)).toBeUndefined();
    expect(resourceJump({ ...bundle, screens: [screen("A", ["Pump", "PUMP"])] }, local, item)).toBeUndefined();
    expect(resourceJump({ ...bundle, screens: [screen("A"), screen("A")] }, local, destination("screen", "Overview"))).toBeUndefined();
  });

  it("keeps unavailable, ambiguous and non-editable tag lookups read-only", () => {
    const bundle = fixture();
    const tag = destination("tag", "ready");
    expect(resourceJump(bundle, local, tag)).toEqual({ panel: "tags", tablePath: tagPath, tag: "Ready" });
    expect(resourceJump(bundle, module, destination("tag", "Connected"))).toBeUndefined();
    expect(resourceJump(bundle, module, destination("tag", "Tank.Motor"))).toBeUndefined();
    expect(resourceJump({ ...bundle, entries: new Map() }, local, tag)).toBeUndefined();
    const other = { ...bundle.tagTables[1]!, path: "source/A/HMI tags/Other.hmi.yml" };
    expect(resourceJump({ ...bundle, tagTables: [...bundle.tagTables, other] }, local, tag)).toBeUndefined();
  });

  it("focuses the matching editor action once, leaving manual table selection intact", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const files = {
      "bundle.json": JSON.stringify({ contents: { resources: [tagPath] } }),
      ".editor/project.json": JSON.stringify({ baseline: [] }),
      [tagPath]: tagSource,
    };
    const snapshot: ProjectSnapshot = {
      name: "Project", recoveryKey: "test",
      files: Object.entries(files).map(([path, text]) => ({
        path, version: "1", readBytes: () => Promise.resolve(new TextEncoder().encode(text)),
      })),
    };
    const jump: ResourceJump = { panel: "tags", tablePath: tagPath, tag: "Ready" };
    const changes = [] as const;
    const onApply = vi.fn();
    const show = (resourceJump: ResourceJump) => act(() => {
      root.render(<ProjectInternalTags snapshot={snapshot} changes={changes} busy={false}
        onApply={onApply} resourceJump={resourceJump} />);
      return Promise.resolve();
    });
    try {
      await show(jump);
      const picker = host.querySelector<HTMLSelectElement>(".project-internal-tags__picker select")!;
      expect(picker.value).toBe(tagPath);
      expect(host.querySelector('[role="alert"]')?.textContent).toBeUndefined();
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit Ready");
      act(() => {
        picker.value = "";
        picker.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await show(jump);
      expect(picker.value).toBe("");
      await show({ ...jump });
      expect(picker.value).toBe(tagPath);
      expect(document.activeElement?.getAttribute("aria-label")).toBe("Edit Ready");
      expect(onApply).not.toHaveBeenCalled();
    } finally {
      act(() => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
