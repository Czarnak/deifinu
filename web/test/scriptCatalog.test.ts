import { describe, expect, it, vi } from "vitest";
import type { BundleEntry, BundleFaceplate } from "../src/bundle/types";
import type { Bundle, ScreenView } from "../src/generated/types";
import { serializeScriptApiInventory } from "../src/scripts/scriptApiInventory";
import { readScriptCatalog } from "../src/scripts/scriptCatalog";
import { memoryEntries, readExampleJson } from "./helpers";

const screenPath = "Station/Panel/Screens/Example.screen.hmi.yml";
const eventPath = "source/Station/Panel/Screens/Example.screen.VirtualEventModule.hmi.js";
const triggerPath = "source/Station/Panel/Screens/Example.screen.VirtualTriggerModule.hmi.js";
const orphanPath = "source/Station/Panel/Screens/Other.screen.VirtualEventModule.hmi.js";
const globalJavaScript = "source/Station/Panel/Scripts/Helpers.hmi.js";
const globalMetadata = "source/Station/Panel/Scripts/Helpers.hmi.yml";

function manifest(sources: string[] = [], resources: string[] = []): Bundle {
  const example = readExampleJson("bundle.json") as Bundle;
  return { ...example, contents: { ...example.contents, sources, resources } };
}

function screen(properties: ScreenView["root"]["properties"]): ScreenView {
  return {
    name: "Example", sourcePath: screenPath, width: 300, height: 200, diagnostics: [],
    root: { id: "root", name: "Example", kind: "screen", objectType: "HmiScreen", visible: true,
      geometry: null, faceplateType: null, properties: {},
      children: [{ id: "switch", name: "Switch", kind: "item", objectType: "HmiButton", visible: true,
        geometry: null, faceplateType: null, properties, children: [] }],
    },
  };
}

function withFiles(files: Record<string, string>): Map<string, BundleEntry> {
  return new Map(memoryEntries(files).map((entry) => [entry.path, entry]));
}

describe("readScriptCatalog", () => {
  it("joins screen events, regular and nested dynamizations, and global modules from VCI sources", async () => {
    const handler = "export async function Example_OnDown() { return SharedHelpers.validate(); }";
    const input = screen({
      EventHandlers: { ".Down": { ObjectType: "HmiScriptEventHandler", EventName: ".Down",
        Script: "VirtualEventModule.Example_OnDown" } },
      Dynamics: { Visible: { ObjectType: "HmiScriptDynamic", Property: "Visible", Script: "VirtualTriggerModule.Blink",
        Triggers: { Trigger_0: { TriggerType: "Cyclic", Cycle: "T1s" } } } },
      Caption: { Dynamics: { Text: { ObjectType: "HmiScriptDynamic", Property: "Text",
        Script: "VirtualTriggerModule.Caption", TagTriggerMode: "Automatic" } } },
    });
    const files = {
      [eventPath]: `import * as SharedHelpers from "SharedHelpers";\n${handler}\n`,
      [triggerPath]: "export function Blink() { return false; }\nexport function Caption() { return 'demo'; }",
      [globalJavaScript]: "export function validate() { return true; }",
      [globalMetadata]: "ScriptModules:\n  SharedHelpers:\n    ObjectType: HmiScriptModule\n",
    };

    const catalog = await readScriptCatalog(manifest([eventPath, triggerPath], [globalJavaScript, globalMetadata]),
      [input], new Map(), withFiles(files));

    expect(catalog.diagnostics).toEqual([]);
    const scripts = catalog.screens.get(screenPath);
    expect(scripts?.events).toEqual([{ itemId: "switch", itemPath: ["Example", "Switch"], itemType: "HmiButton", event: "Down",
      functionName: "Example_OnDown", moduleId: eventPath, source: handler }]);
    expect(scripts?.dynamizations).toMatchObject([
      { propertyPath: ["Visible"], trigger: { kind: "cyclic", cycle: "T1s" }, functionName: "Blink", itemType: "HmiButton" },
      { propertyPath: ["Caption", "Text"], trigger: { kind: "automatic" }, functionName: "Caption" },
    ]);
    expect(catalog.globals.get("SharedHelpers")?.functions.has("validate")).toBe(true);
    expect(scripts?.eventModule?.imports).toEqual(["SharedHelpers"]);
  });

  it("offers unique role choices from scripts without including them in the API count download", async () => {
    const input = screen({
      EventHandlers: { ".Down": { ObjectType: "HmiScriptEventHandler", EventName: ".Down",
        Script: "VirtualEventModule.Example_OnDown" } },
    });
    const files = {
      [eventPath]: `export function Example_OnDown() {
        return HMIRuntime.UserManagement.HasUserRole("Demo operator");
      }`,
      [globalJavaScript]: `export function validate() {
        const user = HMIRuntime.UserManagement;
        const supervisor = "Demo admin";
        return user.HasUserRole(supervisor) || user.HasUserRole("Demo operator");
      }`,
      [globalMetadata]: "ScriptModules:\n  SharedHelpers:\n    ObjectType: HmiScriptModule\n",
    };
    const catalog = await readScriptCatalog(manifest([eventPath], [globalJavaScript, globalMetadata]),
      [input], new Map(), withFiles(files));

    expect(catalog.roleNames).toEqual(["Demo admin", "Demo operator"]);
    expect(catalog.apiInventory.totals).toEqual([
      { api: "HMIRuntime.UserManagement.HasUserRole", classification: "simulated-user", count: 3 },
    ]);
    expect(serializeScriptApiInventory(catalog.apiInventory)).not.toMatch(/Demo admin|Demo operator|roleNames/);
  });

  it("normalizes compiled singleton arrays and deduplicates embedded event source against the module", async () => {
    const path = "faceplates/Demo/1.0.json";
    const pressed = "export async function Demo_OnDown(item) { return item.Name; }";
    const loaded = "export function Demo_OnLoaded() { return true; }";
    const definition: BundleFaceplate = {
      reference: { path, type: "Demo", version: "1.0" },
      definition: { type: "Demo", version: "1.0", compiledName: "Demo_1_0",
        scriptModules: [
          { objectID: 2, name: "EventModule", globalSection: "let counter = 0;", scripts: {
            elementID: 3, functionName: "Demo_OnDown", code: pressed,
          } },
          { scripts: [{ functionName: "Demo_OnLoaded", code: loaded }] },
        ],
        faceplate: { events: [{ eventType: "Script", eventName: "Loaded", script: loaded }] },
        screenItems: [{ elementId: 7, properties: { Name: "Switch" }, events: {
          eventType: "Script", eventName: null, eventId: "opaque", eventHandler: { objectId: 2, elementId: 3 },
          script: `// A compiled event copy\n${pressed}`,
        } }],
      },
    };

    const catalog = await readScriptCatalog(manifest(), [], new Map([[path, definition]]), new Map());

    expect(catalog.diagnostics).toEqual([]);
    const scripts = catalog.faceplates.get(path);
    expect(scripts?.rootItemId).toBe(path);
    expect(scripts?.module?.source).toBe(`let counter = 0;\n${pressed}\n${loaded}`);
    expect(scripts?.events).toMatchObject([
      { itemId: path, event: "Loaded", functionName: "Demo_OnLoaded", source: loaded },
      { itemId: "7", event: "Down", functionName: "Demo_OnDown", source: pressed },
    ]);
  });

  it("preserves explicit interface names and trusts compiled event IDs before handler suffixes", async () => {
    const path = "faceplates/Wrapper/1.0.json";
    const source = "export function Wrapper_OnTapped(item) {}";
    const event = { eventType: "Script", eventHandler: { objectId: 1, elementId: 2 }, script: source };
    const definition: BundleFaceplate = {
      reference: { path, type: "Wrapper", version: "1.0" },
      definition: { type: "Wrapper", version: "1.0", compiledName: "Wrapper_V_1_0",
        scriptModules: [{ objectID: 1, scripts: [{ elementID: 2, functionName: "Wrapper_OnTapped", code: source }] }],
        screenItems: [{ elementId: 7, events: [
          { ...event, eventId: "Unknown", eventName: "OnPulse" },
          { ...event, eventId: "Unknown", eventName: "OnTapped" },
          { ...event, eventId: "Down", eventName: null },
        ] }],
      },
    };
    const catalog = await readScriptCatalog(manifest(), [], new Map([[path, definition]]), new Map());
    expect(catalog.faceplates.get(path)?.events.map(handler => handler.event)).toEqual(["OnPulse", "OnTapped", "Down"]);
  });

  it("retains interface declarations but refuses to guess numeric event IDs or broken handler links", async () => {
    const path = "faceplates/Control/1.0.json";
    const source = "export function Control_OnTapped(item) {}";
    const definition: BundleFaceplate = {
      reference: { path, type: "Control", version: "1.0" },
      definition: { type: "Control", version: "1.0", compiledName: "Control_V_1_0",
        interfaceEvents: [{ name: "Pulse", params: [{ name: "Code", typeSpecifier: "Int, 0x3", isArray: false }] }],
        scriptModules: [{ objectID: 1, scripts: [{ elementID: 2, functionName: "Control_OnTapped", code: source }] }],
        screenItems: [{ elementId: 7, events: [
          { eventType: null, eventId: "99999", eventHandler: { objectId: 1, elementId: 2 } },
          { eventType: "Script", eventId: "Unknown", eventName: "Tapped", eventHandler: { objectId: 1, elementId: 2 } },
          { eventType: "Script", eventName: "Pulse", eventHandler: { objectId: 1, elementId: 3 }, script: source },
        ] }],
      },
    };
    const catalog = await readScriptCatalog(manifest(), [], new Map([[path, definition]]), new Map());
    const scripts = catalog.faceplates.get(path);
    expect(scripts?.events).toEqual([]);
    expect(scripts?.interfaceEvents).toEqual([{ name: "Pulse", params: [{ name: "Code", type: "Int", isArray: false }] }]);
    expect(catalog.diagnostics.map(({ code }) => code)).toEqual([
      "missing-script-function", "missing-script-function", "missing-script-function", "orphan-script-module",
    ]);
  });

  it("includes dormant literal reads and called helpers, but skips direct write-only references", async () => {
    const input = screen({ Dynamics: { Text: {
      ObjectType: "HmiScriptDynamic", Script: "VirtualTriggerModule.ChangeText", TagTriggerMode: "Automatic",
    } } });
    const files = withFiles({
      [triggerPath]: `
        import { read } from "SharedHelpers";
        function helper() { return HMIRuntime.Tags("LocalHelper").Read(); }
        function unrelated() { return Tags("Unrelated").Read(); }
        export function ChangeText() {
          const named = "Guard";
          if (Tags(named).Read()) {
            Tags("DormantWrite").Write(1);
            Tags.Item("IndexedWrite")["Write"](2);
            Tags("OptionalWrite")?.Write(3);
            Tags("DirectValueWrite").Value = 4;
            Tags("CompoundValue").Value += 5;
            Tags("DormantRead").Read();
          }
          function nested() { return Tags(\`LocalNested\`).Read(); }
          return helper() + read() + nested();
        }
      `,
      [globalJavaScript]: 'export function read() { return Tags("ImportedHelper").Read(); }',
      [globalMetadata]: "ScriptModules:\n  SharedHelpers:\n    ObjectType: HmiScriptModule\n",
    });
    const catalog = await readScriptCatalog(manifest([triggerPath], [globalJavaScript, globalMetadata]),
      [input], new Map(), files);
    expect(catalog.screens.get(screenPath)?.dynamizations[0]?.trigger).toEqual({
      kind: "automatic", staticTags: ["Guard", "CompoundValue", "DormantRead", "LocalHelper", "LocalNested", "ImportedHelper"],
    });
  });

  it("links a compiled faceplate dynamization to its companion module by handler identity", async () => {
    const path = "faceplates/Demo/1.0.json";
    const source = 'export function CurrentText() { return Tags("Local").Read(); }';
    const definition: BundleFaceplate = {
      reference: { path, type: "Demo", version: "1.0" },
      definition: { type: "Demo", version: "1.0", compiledName: "Demo_1_0",
        scriptModules: [{ objectID: 2, scripts: { elementID: 3, functionName: "CurrentText", code: source } }],
        screenItems: [{ elementId: 7, properties: { Name: "Label" }, dynamics: { Text: {
          dynamicType: "ScriptDynamic", scriptDynamic: {
            scriptHandler: { objectId: 2, elementId: 3 }, tagTriggerMode: "Automatic",
          },
        } } }],
      },
    };
    const catalog = await readScriptCatalog(manifest(), [], new Map([[path, definition]]), new Map());
    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.faceplates.get(path)?.dynamizations).toEqual([{
      itemId: "7", itemPath: ["Demo", "Label"], property: "Text", propertyPath: ["Text"],
      trigger: { kind: "automatic", staticTags: ["Local"] }, functionName: "CurrentText", moduleId: path, source,
    }]);
    expect(catalog.apiInventory.scripts.find(({ functionName }) => functionName === "CurrentText")?.targets)
      .toEqual([{ sourcePath: path, itemId: "7", itemPath: ["Demo", "Label"], property: "Text", kind: "faceplate" }]);
  });

  it("reports missing functions and nonempty orphan modules without reading undeclared files", async () => {
    const input = screen({ EventHandlers: { Down: {
      ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule.Missing",
    } } });
    const files = withFiles({
      [eventPath]: "// No functions in the event file.",
      [triggerPath]: "// The exporter emits empty trigger companions.",
      [orphanPath]: "export function HasNoScreen() {}",
    });
    const read = vi.fn(() => Promise.resolve("export function UntrustedUndeclared() {}"));
    files.set(globalJavaScript, { path: globalJavaScript, read });

    const catalog = await readScriptCatalog(manifest([eventPath, triggerPath, orphanPath]), [input], new Map(), files);

    expect(catalog.diagnostics.map(({ code, path }) => [code, path])).toEqual([
      ["missing-script-function", screenPath],
      ["orphan-script-module", orphanPath],
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it("skips oversized script files before reading them and diagnoses an unreadable companion only once", async () => {
    const read = vi.fn(() => Promise.resolve(""));
    const files = new Map([[eventPath, { path: eventPath, byteLength: () => Promise.resolve(16 * 1024 * 1024 + 1), read }]]);

    const catalog = await readScriptCatalog(manifest([eventPath]), [screen({})], new Map(), files);

    expect(catalog.diagnostics).toMatchObject([{ code: "unreadable-script-source", path: eventPath }]);
    expect(read).not.toHaveBeenCalled();
  });

  it("walks very deep legacy property records without using the JS call stack", async () => {
    const depth = 12_000;
    const leaf = { Dynamics: { Visible: { ObjectType: "HmiScriptDynamic",
      Script: "VirtualTriggerModule.Blink", TagTriggerMode: "Automatic" } } };
    let nested: ScreenView["root"]["properties"] = leaf;
    for (let i = 0; i < depth; i++) nested = { Nested: nested };
    const input = screen({ ...nested, ...leaf });
    const files = withFiles({ [triggerPath]: "export function Blink() { return false; }" });

    const catalog = await readScriptCatalog(manifest([triggerPath]), [input], new Map(), files);

    expect(catalog.diagnostics).toEqual([]);
    const bindings = catalog.screens.get(screenPath)?.dynamizations;
    expect(bindings?.map(({ propertyPath }) => propertyPath.length)).toEqual([depth + 1, 1]);
    expect(bindings?.[0]?.propertyPath.at(-1)).toBe("Visible");
  });
});
