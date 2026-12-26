import { describe, expect, it, vi } from "vitest";
import { readSources } from "../src/bundle/readSources";
import type { BundleEntry, OpenedBundle } from "../src/bundle/types";
import type { ScreenNode, ScreenView } from "../src/generated/types";
import { moduleTarget } from "../src/language/resourceHelp";
import { overlayProject } from "../src/language/moduleOverlay";
import { contextFor, deviceFor, eventModuleNames, projectFacts } from "../src/scriptEditing/projectFacts";
import { initialDraft, type ScriptTarget } from "../src/scriptEditing/scriptDrafts";

function draft(target: ScriptTarget, directory = "") {
  return initialDraft({ target, directory, source: "", version: "", readOnly: false, label: "fixture" });
}

function screen(device: string, type = "HmiRectangle"): ScreenView {
  const node = (name: string, kind: ScreenNode["kind"], children: ScreenNode[] = []): ScreenNode => ({
    id: name, name, kind, objectType: kind === "item" ? type : kind, properties: {}, geometry: null,
    children, visible: true, faceplateType: null,
  });
  return { name: "Main", sourcePath: device + "Screens/Main.screen.hmi.yml", width: 800, height: 600, diagnostics: [],
    root: node("Main", "screen", [node("Layer", "layer", [node("Group", "group", [node("Pump", "item")])])]) };
}

function fixture(files: Record<string, string>, screens: ScreenView[] = []): OpenedBundle {
  const entries = new Map<string, BundleEntry>(Object.entries(files).map(([path, text]) =>
    [path, { path, read: vi.fn(() => Promise.resolve(text)) }]));
  return {
    manifest: { schemaVersion: "0.4", source: { tiaVersion: "V21.1", deviceType: null },
      contents: { resources: [...entries.keys()] } },
    entries, screens, inventory: null, sourceDiagnostics: [], tagTables: [],
    scriptCatalog: { screens: new Map(), diagnostics: [], globals: new Map() },
  } as unknown as OpenedBundle;
}

const target = { kind: "property", layer: "Layer", item: "Pump", binding: "Visible",
  sourcePath: "A/Screens/Main.screen.hmi.yml" } as const;

describe("device-scoped language facts", () => {
  it("reserves a writer-recognized name even if strict metadata decoding fails", async () => {
    const base = "source/A/Scripts/";
    const bundle = fixture({
      [base + "Core.hmi.js"]: "export function original() {}",
      [base + "Core.hmi.yml"]: "ScriptModules:\n  Tools:\n    ObjectType: HmiScriptModule\n" +
        "    ScriptFile: Core.hmi.js\nMeta: &m foo\nCopy: *m\n",
    });
    const project = await projectFacts(bundle, "a");
    const draft = { name: "tools", path: base + "tools.hmi.yml", draftId: "new:1", source: "export function pending() {}" };
    expect(overlayProject(project, [draft]).modules).toEqual(project.modules);
  });

  it("uses retained entries before deduplication, shares the event picker and never evaluates scripts", async () => {
    const path = "source/A/Scripts/Area/Core.hmi";
    const source = "throw new Error('inert'); export function calculate() {}";
    const bundle = fixture({
      [path + ".js"]: source,
      [path + ".yml"]: "ScriptModules:\n  Tools:\n    ObjectType: HmiScriptModule\n    ScriptFile: Core.hmi.js\n",
      "source/B/Scripts/Tools.hmi.js": "export const fromB = true",
      "source/B/Scripts/Other/Tools.hmi.js": "",
      "source/C/Scripts/Tools.hmi.js": "export {",
      "source/A/Screens/Area/Scripts/Invalid.hmi.js": "",
    });
    const read = vi.fn(() => Promise.resolve(source));
    bundle.entries.get(path + ".js")!.read = read;
    const device = deviceFor(bundle, draft(target));
    const a = await projectFacts(bundle, device);
    expect(await projectFacts(bundle, device)).toBe(a);
    expect(a.modules).toEqual([{ name: "Tools", path: path + ".yml", source }]);
    expect(eventModuleNames(a)).toEqual(["Tools"]);
    expect(read).toHaveBeenCalledTimes(1);
    const b = await projectFacts(bundle, deviceFor(bundle, draft({ kind: "new", key: "t" }, "source/B/Scripts")));
    expect(b.modules).toHaveLength(2);
    expect(eventModuleNames(b)).toEqual([]);
    const c = await projectFacts(bundle, deviceFor(bundle, draft({ kind: "global", path: "source/C/Scripts/Tools.hmi.yml" })));
    expect(c.modules[0]?.source).toBe("export {");
  });

  it("distinguishes an empty module, inaccessible source, invalid metadata and unscoped inputs", async () => {
    const bundle = fixture({
      "source/Scripts/Empty.hmi.js": "",
      "source/Scripts/Other.hmi.js": "",
      "source/Scripts/Other.hmi.yml": "ScriptModules: [",
      "source/Scripts/Hidden.hmi.js": "",
      "source/Scripts/Missing.hmi.js": "",
    });
    const hidden = bundle.entries.get("source/Scripts/Hidden.hmi.js")!;
    const read = vi.fn(() => Promise.resolve(""));
    hidden.read = read;
    hidden.byteLength = () => Promise.resolve(33 * 1024 * 1024);
    bundle.entries.get("source/Scripts/Missing.hmi.js")!.read = () => Promise.reject(new Error("not readable"));
    const root = deviceFor(bundle, draft({ ...target, sourcePath: "Screens/Main.screen.hmi.yml" }));
    expect(root).not.toBe("");
    const facts = await projectFacts(bundle, root);
    expect(facts.modulePaths).toContain("source/Scripts/Other.hmi.yml");
    expect(facts.modulePaths).toContain("source/Scripts/Hidden.hmi.js");
    expect(eventModuleNames(facts)).toEqual(["Empty"]);
    for (const name of ["Hidden", "Missing"]) {
      const module = facts.modules.find(m => m.name === name)!;
      expect(module.source).toBeUndefined();
      expect(module.readOnly).toBe(true);
      expect(moduleTarget(module).readOnly).toBe(true);
    }
    expect(read).not.toHaveBeenCalled();
    expect(facts.partial).toContain("modules");
    const unknown = deviceFor(bundle, draft({ kind: "new", key: "pending" }, ""));
    expect(unknown).toBe("");
    expect((await projectFacts(bundle, unknown)).modules).toEqual([]);
  });

  it("only opens complete editor packages, preserving the actual source path for read-only definitions", async () => {
    const root = "source/A/Scripts/";
    const declaration = (name: string, fields: string) => "ScriptModules:\n  " + name + ":\n" + fields;
    const bundle = fixture({
      [root + "Editable.hmi.js"]: "",
      [root + "Editable.hmi.yml"]: declaration("Editable", "    ObjectType: HmiScriptModule\n    ScriptFile: Editable.hmi.js"),
      [root + "NoFile.hmi.js"]: "",
      [root + "NoFile.hmi.yml"]: declaration("NoFile", "    ObjectType: HmiScriptModule"),
      [root + "NoType.hmi.js"]: "",
      [root + "NoType.hmi.yml"]: declaration("NoType", "    ScriptFile: NoType.hmi.js"),
      [root + "MissingSource.hmi.yml"]: declaration("MissingSource", "    ObjectType: HmiScriptModule\n    ScriptFile: MissingSource.hmi.js"),
      [root + "Case.hmi.js"]: "",
      [root + "case.hmi.yml"]: declaration("Case", "    ObjectType: HmiScriptModule\n    ScriptFile: Case.hmi.js"),
      [root + "Captured.hmi.js"]: "export function read() {}",
    });
    const facts = await projectFacts(bundle, "a");
    const get = (name: string) => facts.modules.find(m => m.name === name)!;
    expect(moduleTarget(get("Editable")).readOnly).toBeUndefined();
    for (const name of ["NoFile", "NoType", "MissingSource", "Case", "Captured"]) {
      expect(get(name).readOnly).toBe(true);
      expect(moduleTarget(get(name)).readOnly).toBe(true);
    }
    expect(moduleTarget(get("Captured"), 16, 20)).toMatchObject({
      path: root + "Captured.hmi.js", from: 16, to: 20, preview: "export function read() {}",
    });
  });

  it("preserves structured paths, integer ranges, precision, bounds and ambiguous table entries", async () => {
    const bundle = fixture({
      "source/A/HMI tags/Local.hmi.yml": [
        "TagTables:", "  Local:", "    StructureTags:", "      Tank:", "        DataType: StructRef",
        "        Connection: PLC", "        .Level:", "          DataType: Int", "          Description: Tank level",
        "    ArrayTags:", "      Buffer:", "        DataType: LIntArray", "        LowerBound: -2", "        Length: 3",
        "        .-2:", "          DataType: LInt", "    SimpleTags:", "      Ready:", "        DataType: Bool",
      ].join("\n"),
      "source/A/HMI tags/Other.hmi.yml": "TagTables:\n  Other:\n    SimpleTags:\n      Ready:\n        DataType: Real",
      "source/B/HMI tags/Other.hmi.yml": "TagTables:\n  Other:\n    SimpleTags:\n      Other:\n        DataType: Bool",
    });
    Object.assign(bundle, await readSources(bundle.manifest, [], bundle.entries));
    const a = await projectFacts(bundle, "a");
    const get = (name: string) => a.tags.find(t => t.name === name);
    expect(get("Tank.Level")).toMatchObject({ type: "Int", jsType: "number", description: "Tank level",
      owner: "Local", min: -32768, max: 32767, connection: "PLC" });
    expect(get("Tank")?.members?.[0]?.name).toBe("Level");
    expect(get("Buffer")).toMatchObject({ lower: -2, upper: 0, length: 3, jsType: "array" });
    expect(get("Buffer[-2]")).toMatchObject({ type: "LInt", precision: 64 });
    expect(a.tags.filter(t => t.name === "Ready")).toHaveLength(2);
    expect(get("Other")).toBeUndefined();
    expect(a.partial).toContain("tags");
    expect(a.family).toBeUndefined();
    expect(a.runtimeBuild).toBeUndefined();
    expect(a.engineeringVersion).toBe("V21.1");
  });

  it("keeps context on the owning screen, ignoring stale automatic trigger inventory", async () => {
    const bundle = fixture({}, [screen("A/"), screen("B/", "HmiButton")]);
    const fact = await projectFacts(bundle, "a");
    expect(fact.screens).toHaveLength(1);
    expect(fact.screens[0]?.members).toContainEqual(expect.objectContaining({ name: "Pump", type: "HmiRectangle" }));
    const dynamic = { property: "Visible", itemId: "Pump", propertyPath: ["Visible"],
      trigger: { kind: "automatic", staticTags: ["OldTag"] } };
    const withTrigger = { ...bundle, scriptCatalog: { ...bundle.scriptCatalog,
      screens: new Map([[target.sourcePath, { events: [], dynamizations: [dynamic] }]]) } } as unknown as OpenedBundle;
    expect(contextFor(withTrigger, draft(target))).toEqual({
      screen: "Main", item: "Pump", itemType: "HmiRectangle", returnType: "boolean", automatic: true,
    });
    expect(contextFor(bundle, draft({ kind: "global", path: "source/A/Scripts/Core.hmi.yml" }))).toEqual({});
  });

  it("uses only the owning device's captured structure definition and stops recursive references", async () => {
    const bundle = fixture({
      "source/A/HMI tags/Local.hmi.yml": [
        "TagTables:", "  Local:", "    StructureTags:", "      Drive:", "        DataType: StructRef",
        "        StructureType: Motor",
      ].join("\n"),
      "source/A/Types/Motor.hmi.yml": [
        "StructureTagTypes:", "  Motor:", "    Members:", "      Running:", "        DataType: Bool",
        "      Nested:", "        DataType: StructRef", "        StructureType: Motor",
      ].join("\n"),
      "source/B/Types/Motor.hmi.yml": "StructureTagTypes:\n  Motor:\n    Members:\n      Other:\n        DataType: Real",
    });
    Object.assign(bundle, await readSources(bundle.manifest, [], bundle.entries));
    const facts = await projectFacts(bundle, "a");
    expect(facts.tags.map(t => t.name)).toEqual(["Drive", "Drive.Running", "Drive.Nested"]);
    expect(facts.tags.at(1)?.jsType).toBe("boolean");
    expect(facts.partial).toContain("tags");
  });
});
