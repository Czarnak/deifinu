import { describe, expect, it } from "vitest";
import type { BundleEntry } from "../src/bundle";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { projectVciScreen } from "../src/editor/projection";
import type { ScreenView } from "../src/generated/types";

const sourcePath = "Screens/Demo.screen.hmi.yml";
const viewPath = "screens/screen-001.json";
const graphicPath = "graphics/badge.png";
const source = `#Version: 2.0
Screens:
  Demo:
    ObjectType: HmiScreen
    Width: 320
    Height: 240
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Label:
            ObjectType: HmiTextItem
            Width: 96
            Height: 48
          Badge:
            ObjectType: HmiGraphicView
            Width: 96
            Height: 48
`;
const view = projectVciScreen({ sourcePath, source });

function project(languages: readonly string[], includeGraphic = false): BundleEntry[] {
  const index = {
    source: { kind: "openness", device: "Demo", compiledAt: null, tool: null },
    graphics: [{ name: "Pump badge", id: 100, file: graphicPath, format: "png",
      width: 96, height: 48, bytes: 42, sha256: "a".repeat(64) }],
  };
  const files = {
    "bundle.json": JSON.stringify({ languages, contents: {
      screens: [viewPath], sources: ["source/" + sourcePath], graphics: "graphics/index.json",
    } }),
    ["source/" + sourcePath]: source,
    "graphics/index.json": JSON.stringify(index),
    ...(includeGraphic ? { [graphicPath]: "captured graphic fixture" } : {}),
  };
  return Object.entries(files).map(([path, text]) => ({ path, read: () => Promise.resolve(text) }));
}

describe("editor project property changes", () => {
  it("uses the project's captured languages when creating a first companion", async () => {
    await expect(planProjectScreenEdits(project(["en-US", "pl-PL"]), view, viewPath, [
      { op: "setItemTexts", item: "Label", values: { "fr-FR": "Bonjour" } },
    ])).rejects.toThrow(/fr-FR/);
    const changes = await planProjectScreenEdits(project([]), view, viewPath, [
      { op: "setItemTexts", item: "Label", values: { "en-US": "Hello", "pl-PL": "Witaj" } },
    ]);
    const manifest = new TextDecoder().decode(changes.find(({ path }) => path === "bundle.json")?.bytes ?? undefined);
    expect(JSON.parse(manifest)).toMatchObject({
      languages: ["en-US", "pl-PL"],
      contents: { sources: ["source/" + sourcePath, "source/Screens/Demo.screen.TextLibrary.hmi.yml"] },
    });
  });

  it("requires a retained file for the graphic selected from the captured index", async () => {
    const operation = { op: "setTypedProperty" as const, item: "Badge", path: ["Graphic"], value: "GraphicCollection.Pump badge" };
    await expect(planProjectScreenEdits(project([], false), view, viewPath, [operation])).rejects.toThrow(/Pump badge/);
    const changes = await planProjectScreenEdits(project([], true), view, viewPath, [operation]);
    const updated = new TextDecoder().decode(changes.find(({ path }) => path === "source/" + sourcePath)?.bytes ?? undefined);
    expect(updated).toContain("GraphicCollection.Pump badge");
  });

  it.each(["VirtualEventModule", "VirtualTriggerModule"])(
    "does not read the unrelated %s during a single-script UI edit", async (other) => {
      const entries = project([]);
      const path = `source/Screens/Demo.screen.${other}.hmi.js`;
      const manifest = JSON.parse(await entries[0]!.read()) as { contents: { sources: string[] } };
      manifest.contents.sources.push(path);
      entries[0] = { path: "bundle.json", read: () => Promise.resolve(JSON.stringify(manifest)) };
      entries.push({ path, read: () => { throw new Error("Unrelated script opened"); } });
      const changes = await planProjectScreenEdits(entries, view, viewPath, other === "VirtualEventModule"
        ? [{ op: "setPropertyScript", item: "Label", property: "Text", script: 'return "Live";' }]
        : [{ op: "setEvent", item: "Label", event: "Tapped", action: { kind: "script", script: "return;" } }]);
      expect(changes.some(change => change.path.endsWith(".hmi.js"))).toBe(true);
      expect(changes.some(change => change.path === path)).toBe(false);
    },
  );

  it("publishes a first automatic property script companion and projects its binding", async () => {
    const changes = await planProjectScreenEdits(project([]), view, viewPath, [
      { op: "setPropertyScript", item: "Label", property: "Text", script: 'return "Running";' },
    ]);
    const triggerPath = "source/Screens/Demo.screen.VirtualTriggerModule.hmi.js";
    const file = (path: string) => new TextDecoder().decode(changes.find((change) => change.path === path)?.bytes ?? undefined);
    expect(file(triggerPath)).toMatch(/export function Deifinu_Text_Trigger_\d+\(item, triggerDataSet\)/u);
    expect(file(triggerPath)).toContain('return "Running";');
    expect(JSON.parse(file("bundle.json"))).toMatchObject({
      contents: { sources: ["source/" + sourcePath, triggerPath] },
    });
    expect(file(viewPath)).toMatch(/VirtualTriggerModule\.Deifinu_Text_Trigger_\d+/u);
  });

  it("refuses to delete an item referenced by a pending property script", async () => {
    const entries = project([]);
    const pending = await planProjectScreenEdits(entries, view, viewPath, [
      { op: "setPropertyScript", item: "Label", property: "Text", script: 'return Screen.Items("Badge").Name;' },
    ]);
    const before = structuredClone(pending);
    const files = new Map(entries.map(entry => [entry.path, entry]));
    for (const { path, bytes } of pending) {
      if (!bytes) throw new Error("Unexpected deletion.");
      files.set(path, {
        path, read: () => Promise.resolve(new TextDecoder().decode(bytes)), readBytes: () => Promise.resolve(bytes),
      });
    }
    const draft = JSON.parse(await files.get(viewPath)!.read()) as ScreenView;
    await expect(planProjectScreenEdits([...files.values()], draft, viewPath, [
      { op: "deleteItem", item: "Badge" },
    ])).rejects.toThrow(/VirtualTriggerModule\.Deifinu_Text_Trigger_1/u);
    expect(pending).toEqual(before);
  });
});
