import { describe, expect, it } from "vitest";
import { isCollection, isMap, isScalar, parseDocument } from "yaml";
import { applyObjectOperation, type ObjectEditOperation } from "../src/editor/objectEdits";
import { itemCatalogue } from "../src/editor/catalogue";

const unmovedItem = `          External:
            ObjectType: UnknownReadOnly
            Custom: {-42: Preserve} # future content
`;
const startingSource = `#Version: 2.0
#DirectExport

Screens:
  Pump:
    ObjectType: HmiScreen
    Height: 240
    Width: 400
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Center:
            ObjectType: HmiCircle
            CenterX: 30
            CenterY: 40
            Radius: 10
          Button:
            ObjectType: HmiButton
            Left: 50 # position
            Top: 10
            Width: 30
            Height: 60
${unmovedItem}      Layer_2:
        ObjectType: HmiLayerPart
`;

const layerPath = (layer: string) => ["Screens", "Pump", "Layers", layer];
const itemPath = (layer = "Layer_0") => [...layerPath(layer), "Items"];

function read(source: string, path: readonly string[]): unknown {
  const value = parseDocument(source).getIn(path);
  return isCollection(value) ? value.toJSON() as unknown : value;
}

function names(source: string, path: readonly string[]): unknown[] {
  const map = parseDocument(source).getIn(path, true);
  if (!isMap(map)) throw new Error(`The test fixture is missing ${path.join(".")}.`);
  return map.items.map(({ key }) => isScalar(key) ? key.value : undefined);
}

function itemProperty(source: string, name: string, field: string, layer?: string): unknown {
  return read(source, [...itemPath(layer), name, field]);
}

function apply(operation: ObjectEditOperation, files: Parameters<typeof applyObjectOperation>[0] = { source: startingSource }) {
  const result = applyObjectOperation(files, "Pump", operation);
  expect(result.diagnostics).toEqual([]);
  return result;
}

describe("references to items in screen companions", () => {
  const remove = { op: "deleteItem", item: "Button" } as const;
  const rename = { op: "renameItem", item: "Button", name: "RunButton" } as const;
  const read = 'export function Read() { return Screen.Items("Button").Left; }';

  it.each([
    { eventModule: read },
    { triggerModule: read },
    { eventModule: "export function Read() { return this.Items.Item('Button'); }" },
    { eventModule: "export function Read(x = Screen.Items('Button')) { var Screen; return x; }" },
    { eventModule: "export function Read() { switch (Screen.Items('Button')) { case 0: const Screen = {}; } }" },
    { triggerModule: "export function Read() { const target = 'Button'; return Screen?.Items(target); }" },
    { eventModule: "export function OnLoad() {}", triggerModule: read },
    { eventModule: read, triggerModule: read },
    { triggerModule: "export function Read() { return Screen.Items.Item('Button'); }" },
    { triggerModule: 'export function Read() { return Screen["Items"](`Button`); }' },
    { triggerModule: 'export function Read() { return Screen.Items("Butt\\u006fn"); }' },
  ])("blocks a reference in the current package %o", (modules) => {
    const files = { source: startingSource, ...modules };
    for (const operation of [remove, rename]) {
      const result = applyObjectOperation(files, "Pump", operation);
      expect(result.diagnostics[0]?.code).toBe("item_reference_found");
      expect(result.diagnostics[0]?.message).toContain(modules.eventModule?.includes("Read")
        ? "VirtualEventModule.Read" : "VirtualTriggerModule.Read");
      expect(result).toMatchObject(files);
    }
    expect(apply({ op: "deleteItem", item: "Center" }, files).source).not.toContain("Center:");
  });

  it.each(["Screen.Items(key)", "Screen.Items.Item()", "Screen.Items[key]('Other')",
    "Screen[method]('Other')", "Screen.Items(`Button${key}`)", "Screen[key]['Item']('Button')",
    "Screen[key][method]('Button')"])("rejects uncertain lookup %s", (call) => {
    const files = { source: startingSource, triggerModule: `export function Check(key) { return ${call}; }` };
    const result = applyObjectOperation(files, "Pump", rename);
    expect(result.diagnostics[0]?.code).toBe("uncertain_item_reference");
    expect(result.diagnostics[0]?.message).toContain("VirtualTriggerModule.Check");
    expect(result).toMatchObject(files);
  });

  it.each(["VirtualEventModule", "VirtualTriggerModule"])("checks declared %s even on a copy", (module) => {
    const filename = `Pump.screen.${module}.hmi.js`;
    const source = startingSource.replace("    Layers:", `    ScriptModules:
      ${module}:
        ObjectType: HmiScriptModule
        ScriptFile: ${filename}
    Layers:`);
    const property = module === "VirtualEventModule" ? "eventModule" : "triggerModule";
    for (const [files, code] of [
      [{ source }, "missing_script_module"],
      [{ source, [property]: "export function broken(" }, "invalid_script_module"],
      [{ source: source.replace(filename, "Other.js"), [property]: read }, "invalid_script_module"],
      [{ source: source.replace(`${module}:\n        ObjectType: HmiScriptModule\n        ScriptFile: ${filename}`, `${module}: null`) },
        "invalid_script_module"],
    ] as const) {
      const result = applyObjectOperation(files, "Pump", { op: "copyItem", item: "Button", name: "Other" });
      expect(result.diagnostics[0]?.code).toBe(code);
      expect(result.diagnostics[0]?.message).toContain(module);
      expect(result).toMatchObject(files);
    }
  });

  it("decodes escaped quotes in retained item names without authoring new reserved names", () => {
    const files = {
      source: startingSource.replace("          Button:", '          "Pump\'s button":'),
      triggerModule: "export function Read() { return Screen.Items('Pump\\'s button'); }",
    };
    const result = applyObjectOperation(files, "Pump", { ...remove, item: "Pump's button" });
    expect(result.diagnostics[0]?.code).toBe("item_reference_found");
  });

  it("allows unrelated tag reads, comments and literal text in either companion", () => {
    const harmless = '// Screen.Items("Button")\nexport function Read() { Tags("Button"); return "Button"; }';
    const files = { source: startingSource, triggerModule: harmless, eventModule: harmless };
    expect(apply(rename, files).source).toContain("RunButton:");
    const eventModule = 'function f(Screen) { Screen.Items("Button"); Tags.Item("Button"); Faceplate.Items("Button"); }';
    expect(apply(rename, { ...files, eventModule }).source).toContain("RunButton:");
    expect(apply(remove, { source: startingSource }).source).not.toContain("Button:");
  });

  it("includes descendants when changing a group and checks children before grouping", () => {
    const group = { op: "groupItems", items: ["Center", "Button"], name: "Assembly" } as const;
    const grouped = apply(group);
    const files = { source: grouped.source, triggerModule: read };
    for (const operation of [
      { op: "deleteItem", item: "Assembly" },
      { op: "ungroupItem", item: "Assembly" },
      { op: "copyItem", item: "Assembly", name: "Other" },
      { op: "moveItemToLayer", item: "Assembly", toLayer: "Layer_2" },
    ] as const) {
      expect(applyObjectOperation(files, "Pump", operation).diagnostics[0]?.code).toBe("item_reference_found");
    }
    const original = { source: startingSource, triggerModule: read };
    expect(applyObjectOperation(original, "Pump", group).diagnostics[0]?.code).toBe("item_reference_found");
  });
});

describe("structural edits on VCI objects", () => {
  it.each(Object.keys(itemCatalogue).filter((type) =>
    itemCatalogue[type]?.group === "base" && type !== "HmiGroup"))("creates %s with its actual VCI discriminator", (type) => {
    const set = type === "HmiFaceplateContainer" ? { ContainedType: "Example_V_0_0_1", Width: 37, Height: 41 } : undefined;
    const input = startingSource.replaceAll("\n", "\r\n");
    const { source } = apply({ op: "addItem", type, name: "New item", ...(set && { set }) }, { source: input });
    expect(itemProperty(source, "New item", "ObjectType")).toBe(type);
    expect(source).toContain(unmovedItem.replaceAll("\n", "\r\n"));
    expect(source.replaceAll("\r\n", "")).not.toContain("\n");
  });

  it("creates and independently copies multilingual text entries", () => {
    const created = apply({ op: "addItem", type: "HmiButton", name: "Start", text: { "en-US": "Start", "pl-PL": "Uruchom" } });
    const copied = apply({ op: "copyItem", item: "Start", name: "Start copy" }, created);
    expect(itemProperty(copied.source, "Start", "Text")).toBe("TextLibrary.Text_1");
    expect(itemProperty(copied.source, "Start copy", "Text")).toBe("TextLibrary.Text_2");
    const textEntries = ["TextLibraries", "TextLibrary", "Entries"];
    expect(read(copied.textLibrary!, [...textEntries, "Text_1", "Text"])).toEqual(["Start", "Uruchom"]);
    expect(read(copied.textLibrary!, [...textEntries, "Text_2", "Text"])).toEqual(["Start", "Uruchom"]);
    expect(copied.source).toContain(unmovedItem);
  });

  it("groups contiguous items and preserves positions, z-order, and unmodified YAML", () => {
    const grouped = apply({ op: "groupItems", items: ["Button", "Center"], name: "Assembly" });
    expect(names(grouped.source, itemPath())).toEqual(["Assembly", "External"]);
    const assembly = [...itemPath(), "Assembly"];
    expect(["Left", "Top", "Width", "Height"].map((field) => read(grouped.source, [...assembly, field]))).toEqual([20, 10, 60, 60]);
    expect(names(grouped.source, [...assembly, "Items"])).toEqual(["Center", "Button"]);
    expect(["CenterX", "CenterY"].map((field) => read(grouped.source, [...assembly, "Items", "Center", field]))).toEqual([10, 30]);
    const ungrouped = apply({ op: "ungroupItem", item: "Assembly" }, grouped);
    expect(ungrouped.source).toBe(startingSource);
  });

  it("reorders, renames, moves, and removes entries without touching unknown objects", () => {
    const ordered = apply({ op: "orderItem", item: "Button", index: 0 });
    expect(names(ordered.source, itemPath())).toEqual(["Button", "Center", "External"]);
    const renamed = apply({ op: "renameItem", item: "Button", name: "Operator Button" }, ordered);
    const created = apply({ op: "createLayer", index: 1 }, renamed);
    const moved = apply({ op: "moveItemToLayer", item: "Operator Button", toLayer: "Layer_1" }, created);
    expect(itemProperty(moved.source, "Operator Button", "Left", "Layer_1")).toBe(50);
    expect(names(moved.source, ["Screens", "Pump", "Layers"])).toEqual(["Layer_0", "Layer_1", "Layer_2"]);
    const deleted = apply({ op: "deleteItem", item: "Operator Button" }, moved);
    expect(read(deleted.source, itemPath("Layer_1"))).toBeUndefined();
    expect(deleted.source).toContain(unmovedItem);
  });

  it("can rename a button whose static label matches the item name", () => {
    const source = startingSource.replace("Height: 60", "Height: 60\n            Text: Button");
    const renamed = apply({ op: "renameItem", item: "Button", name: "RunButton" }, { source });
    expect(itemProperty(renamed.source, "RunButton", "Text")).toBe("Button");
  });

  it("keeps leading and inline comments attached to reordered objects", () => {
    const source = startingSource.replace("          Center:", "          # Circle description\n          Center:")
      .replace("          Button:", "          # Button description\n          Button:");
    const result = apply({ op: "orderItem", item: "Button", index: 0 }, { source });
    expect(result.source).toContain("          # Button description\n          Button:");
    expect(result.source).toContain("          # Circle description\n          Center:");
    expect(result.source.indexOf("# Button description")).toBeLessThan(result.source.indexOf("# Circle description"));
  });

  it("preserves dynamic geometry by rejecting group reparenting", () => {
    const source = startingSource.replace("Left: 50 # position", `Left: 50
            Dynamics:
              Left:
                ObjectType: HmiTagDynamic
                Tag: Position
                Property: Left`);
    const result = applyObjectOperation({ source }, "Pump", { op: "groupItems", items: ["Center", "Button"], name: "Group" });
    expect(result.diagnostics[0]).toMatchObject({ code: "dynamic_position", property: "Left" });
    expect(result.source).toBe(source);
  });

  it("requires the captured VCI namespaces for graphic and list references", () => {
    const result = applyObjectOperation({ source: startingSource }, "Pump", {
      op: "addItem", type: "HmiGraphicView", name: "Icon", set: { Graphic: "Logo" },
    });
    expect(result.diagnostics[0]).toMatchObject({ code: "invalid_item_property", property: "Graphic" });
    const created = apply({ op: "addItem", type: "HmiGraphicView", name: "Icon", set: { Graphic: "GraphicCollection.Logo" } });
    const symbolic = apply({ op: "addItem", type: "HmiSymbolicIOField", name: "State", set: { ResourceList: "@Default.States" } }, created);
    expect(itemProperty(symbolic.source, "Icon", "Graphic")).toBe("GraphicCollection.Logo");
    expect(itemProperty(symbolic.source, "State", "ResourceList")).toBe("@Default.States");
  });

  it("ungroups with the static default rotation fields emitted on TIA round trip", () => {
    const grouped = apply({ op: "groupItems", items: ["Center", "Button"], name: "Assembly" });
    const source = grouped.source.replace("ObjectType: HmiGroup", "ObjectType: HmiGroup\n            RotationAngle: 0\n            RotationCenterPlacement: AbsoluteFromCenter");
    expect(apply({ op: "ungroupItem", item: "Assembly" }, { source }).source).toBe(startingSource);
  });

  it("rejects known references, unknown objects, invalid names and non-contiguous grouping", () => {
    const referenced = startingSource.replace("Custom: {-42: Preserve}", "Source: Pump.Layers.Layer_0.Items.Button#BackColor");
    for (const [source, operation, code] of [
      [referenced, { op: "renameItem", item: "Button", name: "Another" }, "item_reference_found"],
      [startingSource, { op: "deleteItem", item: "External" }, "locked_item"],
      [startingSource, { op: "renameItem", item: "Button", name: "Room#1" }, "invalid_tia_name"],
      [startingSource, { op: "copyItem", item: "Button", name: "center" }, "duplicate_item"],
    ] as const) {
      const result = applyObjectOperation({ source }, "Pump", operation);
      expect(result.diagnostics[0]?.code).toBe(code);
      expect(result.source).toBe(source);
    }
    const newItem = apply({ op: "addItem", type: "HmiRectangle", name: "Last" });
    const result = applyObjectOperation(newItem, "Pump", { op: "groupItems", items: ["Button", "Last"], name: "Pair" });
    expect(result.diagnostics[0]?.code).toBe("noncontiguous_group_items");
  });

  it("writes a change-screen event with the matching event module and keeps other event code", () => {
    const first = apply({ op: "setEvent", item: "Button", event: "Tapped", action: { kind: "changeScreen", screen: "Overview" } });
    expect(read(first.source, ["Screens", "Pump", "ScriptModules", "VirtualEventModule", "ScriptFile"])).toBe("Pump.screen.VirtualEventModule.hmi.js");
    const eventPath = [...itemPath(), "Button", "EventHandlers"];
    expect(read(first.source, [...eventPath, "EventHandler_0", "EventName"])).toBe("Tapped");
    expect(read(first.source, [...eventPath, "EventHandler_0", "Script"])).toBe("VirtualEventModule.Deifinu_Tapped_1");
    expect(read(first.source, [...eventPath, "EventHandler_0", "ESOrigin"])).toBe("FunctionList");
    expect(first.eventModule).toContain('HMIRuntime.UI.SysFct.ChangeScreen("Overview", "~");');
    const second = apply({
      op: "setEvent", item: "Button", event: "Down",
      action: { kind: "script", script: 'await Promise.resolve(); HMIRuntime.Trace("Down");' },
    }, first);
    expect(second.eventModule?.startsWith(first.eventModule!)).toBe(true);
    const removed = apply({ op: "setEvent", item: "Button", event: "Tapped", action: null }, second);
    expect(names(removed.source, eventPath)).toEqual(["EventHandler_1"]);
    expect(removed.eventModule).toBe(second.eventModule);
    expect(removed.source).toContain(unmovedItem);
  });

  it.each([
    ["HmiRectangle", "KeyDown", "item, keyCode, modifiers"],
    ["HmiTextItem", "KeyUp", "item, keyCode, modifiers"],
    ["HmiScreenWindow", "Activated", "item"],
    ["HmiFaceplateContainer", "Deactivated", "item"],
    ["HmiGraphicView", "ContextTapped", "item, x, y, modifiers, trigger"],
    ["HmiToggleSwitch", "StateChanged", "item, isAlternate"],
  ])("round-trips %s %s with its own signature", (type, event, parameters) => {
    const source = startingSource.replace("HmiButton", type).replaceAll("\n", "\r\n");
    const operation = { op: "setEvent", item: "Button", event, action: { kind: "script", script: "run();" } } as const;
    const first = apply(operation, { source });
    const pair = itemProperty(first.source, "Button", "EventHandlers");
    expect(pair).toEqual({ EventHandler_0: { ObjectType: "HmiScriptEventHandler", Type: "Script", EventName: event,
      Script: `VirtualEventModule.Deifinu_${event}_1` } });
    expect(first.eventModule).toContain(`export async function Deifinu_${event}_1(${parameters})`);
    const again = apply(operation, first);
    expect(again.source).toBe(first.source);
    expect(again.eventModule).toBe(first.eventModule);
    const removed = apply({ ...operation, action: null }, again);
    expect(itemProperty(removed.source, "Button", "EventHandlers")).toBeUndefined();
    expect(removed.eventModule).toBe(first.eventModule);
  });

  it("binds a grouped circle independently and rejects the group", () => {
    const grouped = apply({ op: "groupItems", items: ["Center", "Button"], name: "Assembly" });
    const operation = { op: "setEvent", item: "Center", layer: "Layer_0", event: "KeyUp",
      action: { kind: "changeScreen", screen: "Overview" } } as const;
    const edited = apply(operation, grouped);
    const base = [...itemPath(), "Assembly"];
    expect(read(edited.source, [...base, "Items", "Center", "EventHandlers", "EventHandler_0", "ESOrigin"])).toBe("FunctionList");
    expect(read(edited.source, [...base, "EventHandlers"])).toBeUndefined();
    const denied = applyObjectOperation(edited, "Pump", { ...operation, item: "Assembly" });
    expect(denied.diagnostics[0]?.code).toBe("unsupported_event");
    expect(denied.source).toBe(edited.source);
  });

  it("rejects linking an existing pointer function as a keyboard event", () => {
    const first = apply({ op: "setEvent", item: "Button", event: "Tapped", action: { kind: "script", script: "run();" } });
    const result = applyObjectOperation(first, "Pump", { op: "setEvent", item: "Center", event: "KeyDown",
      action: { kind: "existing", functionName: "Deifinu_Tapped_1" } });
    expect(result.diagnostics[0]?.code).toBe("incompatible_event_signature");
    expect(result.source).toBe(first.source);
    expect(result.eventModule).toBe(first.eventModule);
  });

  it("keeps an existing export unchanged when linked and refuses ambiguous removal", () => {
    const first = apply({ op: "setEvent", item: "Button", event: "KeyDown", action: { kind: "script", script: "run();" } });
    const link = { op: "setEvent", item: "Center", event: "KeyDown",
      action: { kind: "existing", functionName: "Deifinu_KeyDown_1" } } as const;
    const edited = apply(link, first);
    expect(edited.eventModule).toBe(first.eventModule);
    expect(itemProperty(edited.source, "Center", "EventHandlers")).toMatchObject({
      EventHandler_0: { EventName: "KeyDown", Script: "VirtualEventModule.Deifinu_KeyDown_1" },
    });
    const source = edited.source.replace("EventHandler_0:", "Other: { EventName: .KeyDown }\n              EventHandler_0:");
    const result = applyObjectOperation({ ...edited, source }, "Pump", { ...link, action: null });
    expect(result.diagnostics[0]?.code).toBe("ambiguous_event");
    expect(result.source).toBe(source);
  });

  it("does not overwrite an existing export with different arguments or strip unknown metadata", () => {
    const operation = { op: "setEvent", item: "Center", event: "KeyDown",
      action: { kind: "script", script: "run(keyCode);" } } as const;
    const before = apply(operation);
    const eventModule = before.eventModule!.replaceAll("keyCode", "previousName");
    const replaced = applyObjectOperation({ ...before, eventModule }, "Pump", {
      ...operation, action: { kind: "script", script: "run(modifiers);" },
    });
    expect(replaced.diagnostics[0]?.code).toBe("incompatible_event_signature");
    expect(replaced.source).toBe(before.source);
    expect(replaced.eventModule).toBe(eventModule);
    const source = before.source.replace("Type: Script", "Type: Script\n                Additional: metadata");
    for (const action of [null, operation.action]) {
      const result = applyObjectOperation({ ...before, source }, "Pump", { ...operation, action });
      expect(result.diagnostics[0]?.code).toBe("unsupported_event_handler");
      expect(result.source).toBe(source);
      expect(result.eventModule).toBe(before.eventModule);
    }
  });

  it("protects an unknown retained event when removal is requested", () => {
    const before = apply({ op: "setEvent", item: "Center", event: "KeyDown", action: { kind: "script", script: "run();" } });
    const source = before.source.replace("EventName: KeyDown", "EventName: FutureEvent");
    const result = applyObjectOperation({ ...before, source }, "Pump",
      { op: "setEvent", item: "Center", event: "FutureEvent", action: null });
    expect(result.diagnostics[0]?.code).toBe("unsupported_event");
    expect(result.source).toBe(source);
  });

  it("protects a retained binding against removal with an unavailable or incompatible companion", () => {
    const operation = { op: "setEvent", item: "Center", event: "KeyDown" } as const;
    const before = apply({ ...operation, action: { kind: "script", script: "run();" } });
    for (const [files, code] of [
      [{ source: before.source }, "missing_event_module"],
      [{ ...before, eventModule: "export function broken(" }, "invalid_event_script"],
      [{ ...before, eventModule: before.eventModule!.replace("keyCode", "other") }, "incompatible_event_signature"],
    ] as const) {
      const result = applyObjectOperation(files, "Pump", { ...operation, action: null });
      expect(result.diagnostics[0]?.code).toBe(code);
      expect(result.source).toBe(before.source);
    }
  });

  it("preserves comments and the previous function when editing an existing handler", () => {
    const operation = { op: "setEvent", item: "Center", event: "KeyUp",
      action: { kind: "script", script: "run();" } } as const;
    const before = apply(operation);
    const source = before.source.replace("EventName: KeyUp", "EventName: KeyUp # key released")
      .replace("Script: VirtualEventModule.Deifinu_KeyUp_1", "Script: VirtualEventModule.Deifinu_KeyUp_1 # target");
    const next = apply({ ...operation, action: { kind: "script", script: "stop();" } }, { ...before, source });
    expect(next.source).toBe(source.replace("Deifinu_KeyUp_1", "Deifinu_KeyUp_2"));
    expect(next.eventModule?.startsWith(before.eventModule!)).toBe(true);
  });

  it("rejects InputFinished on an output-only IO field", () => {
    const source = apply({ op: "addItem", type: "HmiIOField", name: "Display", set: { IOFieldType: "Output" } }).source;
    const result = applyObjectOperation({ source }, "Pump", {
      op: "setEvent", item: "Display", event: "InputFinished", action: { kind: "script", script: 'HMIRuntime.Trace("input");' },
    });
    expect(result.diagnostics[0]).toMatchObject({ code: "unsupported_event_mode", property: "IOFieldType" });
    expect(result.source).toBe(source);
  });
});
