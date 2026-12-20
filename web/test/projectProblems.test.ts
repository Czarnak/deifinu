import { describe, expect, it, vi } from "vitest";
import type { BundleEntry } from "../src/bundle/types";
import { readProjectProblems } from "../src/editor/projectProblems";
import type { Bundle, DeviceType } from "../src/generated/types";

const header = "#Version: 2.0\n#DirectExport\n";
const screenPath = "DemoStation/DemoPanel/Screens/Demo.screen.hmi.yml";
const main = `source/${screenPath}`;
const script = "source/DemoStation/DemoPanel/Scripts/Maintenance.hmi.yml";
const scriptFile = "source/demostation/DemoPanel/scripts/Maintenance.hmi.js";
const tags = "source/DemoStation/DemoPanel/HMI tags/Inputs.tagtable.hmi.yml";
const screenYaml = `${header}Screens:
  Demo:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Label:
            ObjectType: HmiTextItem
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Down
`;
const scriptYaml = `${header}ScriptModules:
  Maintenance:
    ObjectType: HmiScriptModule
    ScriptFile: Maintenance.hmi.js
`;

function project(sources: string[] = [], resources: string[] = [], deviceType: DeviceType = "PcRuntime") {
  const manifest: Bundle = {
    schemaVersion: "0.5",
    name: "Test Project",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType },
    createdAt: "2026-01-01T00:00:00Z",
    languages: [],
    registry: null,
    contents: { scenarios: [], screens: [], faceplates: [], sources, resources },
  };
  return {
    manifest,
    screens: sources.includes(main) ? [{ sourcePath: screenPath, name: "Demo" }] : [],
    entries: new Map<string, BundleEntry>(),
    sourceDiagnostics: [],
  };
}
function file(bundle: ReturnType<typeof project>, path: string, text: string) {
  bundle.entries.set(path, { path, read: () => Promise.resolve(text) });
}

describe("project Problems", () => {
  it("uses the current source entry and checks events against the bundle's device profile", async () => {
    const working = project([main]);
    file(working, main, screenYaml);
    await expect(readProjectProblems(working)).resolves.toEqual([
      expect.objectContaining({
        path: main, severity: "error", code: "unsupported_item_event", item: "Label", screen: "Demo", property: "EventName",
      }),
    ]);

    working.manifest.source.deviceType = "UnifiedComfortPanel";
    await expect(readProjectProblems(working)).resolves.toEqual([]);
    working.manifest.source.deviceType = "PcRuntime";
    file(working, main, screenYaml.replace("HmiTextItem", "HmiButton"));
    await expect(readProjectProblems(working)).resolves.toEqual([]);
  });

  it("looks up an exact script basename in the retained directory without reading JavaScript", async () => {
    const working = project([], [script, scriptFile, "inventory/report.json"]);
    file(working, script, scriptYaml);
    const readJavaScript = vi.fn(() => Promise.reject(new Error("JavaScript must not be read")));
    working.entries.set(scriptFile, { path: scriptFile, read: readJavaScript });
    await expect(readProjectProblems(working)).resolves.toEqual([]);

    file(working, script, scriptYaml.replace("Maintenance.hmi.js", "maintenance.hmi.js"));
    await expect(readProjectProblems(working)).resolves.toEqual([
      expect.objectContaining({
        path: script, severity: "error", code: "missing_script_companion", property: "ScriptFile",
      }),
    ]);
    expect(readJavaScript).not.toHaveBeenCalled();
  });

  it("passes captured tag-table resources to the shared preflight and reports missing entries", async () => {
    const working = project([], [tags, script]);
    file(working, tags, `${header}TagTables: []\n`);
    const problems = await readProjectProblems(working);
    expect(problems).toEqual([
      expect.objectContaining({ path: script, code: "missing_source", severity: "error" }),
      expect.objectContaining({ path: tags, code: "invalid_tag_table_source", severity: "error" }),
    ]);
    expect(typeof problems[0]?.suggestion).toBe("string");
  });

  it("reports a missing localized companion on the owning screen", async () => {
    const working = project([main], [], "UnifiedComfortPanel");
    file(working, main, screenYaml.replace("ObjectType: HmiTextItem", "ObjectType: HmiTextItem\n            Text: TextLibrary.Label"));
    await expect(readProjectProblems(working)).resolves.toEqual([
      expect.objectContaining({
        path: main, severity: "error", code: "screen_companion", screen: "Demo", message: "Missing the TextLibrary companion.",
      }),
    ]);
  });

  it("stops a stale check after the current read completes", async () => {
    const working = project([main], [tags]);
    const controller = new AbortController();
    working.entries.set(main, { path: main, read: () => {
      controller.abort();
      return Promise.resolve(screenYaml);
    } });
    const readNext = vi.fn(() => Promise.resolve(""));
    working.entries.set(tags, { path: tags, read: readNext });
    await expect(readProjectProblems(working, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(readNext).not.toHaveBeenCalled();
  });
});
