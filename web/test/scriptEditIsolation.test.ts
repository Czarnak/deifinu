import { describe, expect, it } from "vitest";
import { planProjectGlobalScriptEdit } from "../src/editor/projectContentEdits";
import { projectEntries } from "../src/editor/projectFiles";
import { planProjectScreenEdits } from "../src/editor/projectScreenEdits";
import { projectManifestPath, projectMetadataPath } from "../src/editor/projectScreenLifecycle";
import { projectVciScreen } from "../src/editor/projection";
import type { ScreenEditOperation } from "../src/editor/screenEdits";

const snapshot = { name: "Lab", recoveryKey: "script-isolation", files: [] };
const encode = (text: string) => new TextEncoder().encode(text);
const invalid = Uint8Array.from([0xff, 0x80, 0x61]);

describe("independent retained script edits", () => {
  it("scopes Create metadata reads to the destination device and preserves path and name collision checks", async () => {
    const directory = "source/A/Scripts";
    const files = [
      { path: "source/B/Scripts/Bad.hmi.yml", bytes: invalid },
      { path: "source/B/Scripts/Bad.hmi.js", bytes: invalid },
      { path: directory + "/Shared/Module.hmi.yml", bytes: encode(
        "ScriptModules:\n  Motor:\n    ObjectType: HmiScriptModule\n    ScriptFile: Module.hmi.js\n") },
      { path: directory + "/Shared/Module.hmi.js", bytes: invalid },
      { path: directory + "/Other.hmi.js", bytes: invalid },
    ];
    const entries = projectEntries(snapshot, [
      ...files, { path: projectMetadataPath, bytes: encode(JSON.stringify({ baseline: [] })) },
      { path: projectManifestPath, bytes: encode(JSON.stringify({ contents: { resources: files.map(f => f.path) } })) },
    ]);
    const create = (name: string, dir = directory) => planProjectGlobalScriptEdit(entries,
      { op: "createGlobalScript", directory: dir, name, source: "export const n = 1;" });
    const result = await create("Independent");
    expect(result.diagnostics).toEqual([]);
    expect(result.edits.map(edit => edit.path)).toEqual([
      directory + "/Independent.hmi.yml", directory + "/Independent.hmi.js", projectManifestPath,
    ]);
    await expect(create("Motor")).rejects.toThrow("already occupies");
    await expect(create("other")).rejects.toThrow("already occupies");
    await expect(create("New", "source/B/Scripts")).rejects.toThrow();
  });

  it.each(["event", "property"])("retains an unreadable sibling byte-for-byte for a single %s edit", async kind => {
    const viewPath = "views/001.json";
    const sourcePath = "A/Screens/Pump.screen.hmi.yml";
    const opaque = kind === "event" ? "VirtualTriggerModule" : "VirtualEventModule";
    const siblingPath = `source/A/Screens/Pump.screen.${opaque}.hmi.js`;
    const source = [
      "#Version: 2.0", "Screens:", "  Pump:", "    ObjectType: HmiScreen", "    Height: 100", "    Width: 100",
      "    ScriptModules:", `      ${opaque}:`, "        ObjectType: HmiScriptModule",
      `        ScriptFile: Pump.screen.${opaque}.hmi.js`,
      "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:",
      "          Target:", "            ObjectType: HmiRectangle", "            Height: 20", "            Width: 20", "",
    ].join("\r\n");
    const view = projectVciScreen({ sourcePath, source });
    const files = [{ path: "source/" + sourcePath, bytes: encode(source) }, { path: siblingPath, bytes: invalid }];
    const contents = { screens: [viewPath], sources: files.map(f => f.path) };
    const changes = [...files, { path: projectManifestPath, bytes: encode(JSON.stringify({ contents })) }];
    const event: ScreenEditOperation = { op: "setEvent", event: "Tapped", item: "Target",
      action: { kind: "script", script: "return 1;" } };
    const property: ScreenEditOperation = { op: "setPropertyScript", item: "Target", property: "Visible", script: "return true;" };
    const apply = (...operations: ScreenEditOperation[]) =>
      planProjectScreenEdits(projectEntries(snapshot, changes), view, viewPath, operations);
    const planned = await apply(kind === "event" ? event : property);
    expect(planned.some(change => change.path === siblingPath)).toBe(false);
    const after = new Map(projectEntries(snapshot, [...changes, ...planned]).map(entry => [entry.path, entry]));
    expect(await after.get(siblingPath)!.readBytes!()).toEqual(invalid);
    expect(await after.get(viewPath)!.read()).not.toContain(`Missing the ${opaque} companion`);
    await expect(apply(event, property)).rejects.toThrow();
  });
});
