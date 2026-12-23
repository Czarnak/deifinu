import { describe, expect, it, vi } from "vitest";
import {
  checkScreenImport, checkScriptImport, checkTagTableImport, validateTiaName, validateVciFileStem,
} from "../src/editor/importDiagnostics";

const header = "#Version: 2.0\n#DirectExport\n";
const pcRuntime = { tiaVersion: "V21.1", deviceType: "PcRuntime" };

function screen(items: string, fields = ""): string {
  return `${header}Screens:
  Demo:
    ObjectType: HmiScreen
${fields}    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
${items}`;
}

describe("SIMATIC SD import preflight", () => {
  it("reports the nested group, the children at risk, and the converter that TIA may fail to resolve", () => {
    const source = screen(`          Outer:
            ObjectType: HmiGroup
            Items:
              Inner:
                ObjectType: HmiGroup
                Items:
                  Hit:
                    ObjectType: HmiButton
                    Dynamics:
                      Enabled:
                        ObjectType: HmiTagDynamic
                        ValueConverter: ValueConverter_3
                  Mark:
                    ObjectType: HmiRectangle
`, `    ValueConverters:
      ValueConverter_3:
        ObjectType: HmiValueConverter
        ConditionType: Undefined
`);
    const results = checkScreenImport({ source }, { profile: pcRuntime, screen: null });
    expect(results).toEqual([
      expect.objectContaining({
        code: "nested_group_import_loss", screen: "Demo", item: "Inner", severity: "error",
      }),
      expect.objectContaining({
        code: "nested_group_converter", screen: "Demo", item: "Hit", severity: "error",
        property: "Enabled", value: "ValueConverter_3",
      }),
    ]);
    expect(results[0]?.message).toMatch(/Outer.*Hit.*Mark/);
  });

  it("accepts retained Undefined converters and reports genuinely unresolved converter names", () => {
    const source = screen(`          Outer:
            ObjectType: HmiGroup
            Items:
              Hit:
                ObjectType: HmiButton
                Dynamics:
                  Enabled:
                    ObjectType: HmiTagDynamic
                    ValueConverter: ValueConverter_3
`, `    ValueConverters:
      ValueConverter_3:
        ObjectType: HmiValueConverter
        ConditionType: Undefined
`);
    expect(checkScreenImport({ source })).toEqual([]);
    expect(checkScreenImport({ source: source.replace("ValueConverter: ValueConverter_3", "ValueConverter: Missing") }))
      .toEqual([expect.objectContaining({ code: "missing_value_converter", item: "Hit", property: "Enabled", value: "Missing" })]);
  });

  it("warns when an explicit converter default can be skipped", () => {
    const source = screen("          Lamp: { ObjectType: HmiRectangle }\n", `    ValueConverters:
      ValueConverter_0:
        ObjectType: HmiValueConverter
        Default: 12
`);
    expect(checkScreenImport({ source })).toEqual([expect.objectContaining({
      code: "value_converter_default_ignored", item: "ValueConverter_0", property: "Default", severity: "warning",
    })]);
  });

  it("checks event ownership against the PC Runtime catalogue and preserves button Down", () => {
    const source = screen(`          Button:
            ObjectType: HmiButton
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Down
          Label:
            ObjectType: HmiTextItem
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Down
          Unknown:
            ObjectType: HmiCustomThing
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Down
          Faceplate:
            ObjectType: HmiFaceplateContainer
            ContainedType: Library_V_0_0_1
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Relayed
`);
    const [diagnostic] = checkScreenImport({ source }, { profile: pcRuntime });
    expect(checkScreenImport({ source }, { profile: pcRuntime })).toHaveLength(1);
    expect(diagnostic).toMatchObject({ code: "unsupported_item_event", item: "Label", value: "Down" });
    expect(checkScreenImport({ source }, { profile: { tiaVersion: "V20", deviceType: "ComfortPanel" } })).toEqual([]);
  });

  it("reports configured group events even without a device profile", () => {
    const source = screen(`          Group:
            ObjectType: HmiGroup
            EventHandlers:
              EventHandler_0:
                ObjectType: HmiScriptEventHandler
                EventName: Tapped
`);
    expect(checkScreenImport({ source })).toEqual([expect.objectContaining({
      code: "unsupported_item_event", item: "Group", value: "Tapped",
    })]);
  });

  it("keeps retained Runtime-only alarm events distinct from invalid assignments", () => {
    const source = screen(`          Alarms:
            ObjectType: HmiAlarmControl
            EventHandlers:
              EventHandler_0: { ObjectType: HmiScriptEventHandler, EventName: CommandFired }
              EventHandler_1: { ObjectType: HmiScriptEventHandler, EventName: SelectionChanged }
              EventHandler_2: { ObjectType: HmiScriptEventHandler, EventName: RetainedAction }
          Label:
            ObjectType: HmiTextItem
            EventHandlers:
              EventHandler_0: { ObjectType: HmiScriptEventHandler, EventName: Down }
`);
    expect(checkScreenImport({ source }, { profile: pcRuntime })).toEqual([
      expect.objectContaining({ code: "unverified_item_event", value: "SelectionChanged", severity: "warning" }),
      expect.objectContaining({ code: "unverified_item_event", value: "RetainedAction", severity: "warning" }),
      expect.objectContaining({ code: "unsupported_item_event", value: "Down", severity: "error" }),
    ]);
  });

  it("reports a short link to a local object and a qualified link whose local object is missing", () => {
    const source = screen(`          SourceLamp:
            ObjectType: HmiRectangle
          TargetLamp:
            ObjectType: HmiRectangle
            Dynamics:
              BackColor:
                ObjectType: HmiPropertyLinkDynamic
                Source: SourceLamp.BackColor
`);
    expect(checkScreenImport({ source })).toEqual([expect.objectContaining({
      code: "unqualified_property_source", item: "TargetLamp", property: "BackColor",
      suggestion: "Demo.Layers.Layer_0.Items.SourceLamp#BackColor",
    })]);
    const qualified = source.replace("SourceLamp.BackColor", "'Demo.Layers.Layer_0.Items.SourceLamp#BackColor'");
    expect(checkScreenImport({ source: qualified })).toEqual([]);
    expect(checkScreenImport({ source: qualified.replace("Items.SourceLamp#", "Items.NoLamp#") }))
      .toEqual([expect.objectContaining({ code: "missing_property_source", item: "TargetLamp", property: "BackColor" })]);
    expect(checkScreenImport({ source: qualified.replace("Demo.Layers", "OtherScreen.Layers") })).toEqual([]);
  });

  it("uses only a complete library inventory to diagnose a missing faceplate type", () => {
    const source = screen(`          Face:
            ObjectType: HmiFaceplateContainer
            ContainedType: Library_V_0_0_1
`);
    expect(checkScreenImport({ source })).toEqual([]);
    expect(checkScreenImport({ source }, { knownFaceplateTypes: [] })).toEqual([expect.objectContaining({
      code: "missing_faceplate_type", item: "Face", property: "ContainedType", value: "Library_V_0_0_1",
    })]);
    expect(checkScreenImport({ source }, { knownFaceplateTypes: ["Library_V_0_0_1"] })).toEqual([]);
  });

  it("checks retained script companions without requiring attributes omitted by live TIA exports", () => {
    const source = `${header}ScriptModules:
  DemoModule:
    ObjectType: HmiScriptModule
    ScriptFile: DemoModule.hmi.js
`;
    expect(checkScriptImport(source, ["DemoModule.hmi.js"])).toEqual([]);
    expect(checkScriptImport(source, [])).toEqual([expect.objectContaining({
      code: "missing_script_companion", item: "DemoModule", property: "ScriptFile", value: "DemoModule.hmi.js",
    })]);
    expect(checkScriptImport(source.replace("DemoModule.hmi.js", "../DemoModule.hmi.js"), ["../DemoModule.hmi.js"]))
      .toEqual([expect.objectContaining({ code: "invalid_script_companion", item: "DemoModule" })]);
    const withScreenScript = screen("          Lamp: { ObjectType: HmiRectangle }\n", `    ScriptModules:
      VirtualEventModule:
        ObjectType: HmiScriptModule
        ScriptFile: Demo.screen.VirtualEventModule.hmi.js
`);
    expect(checkScreenImport({ source: withScreenScript })).toEqual([]);
    expect(checkScreenImport({ source: withScreenScript }, { retainedFiles: [] }))
      .toEqual([expect.objectContaining({ code: "missing_script_companion", screen: "Demo", item: "VirtualEventModule" })]);
  });

  it("reports malformed tag YAML and recognizes native structured tags without guessing PLC or UDT semantics", () => {
    const valid = `${header}StructureTags:
  Cell:
    ObjectType: HmiStructureTag
    DataType: Struct
    StructureType: LibraryUDT
`;
    expect(checkTagTableImport(valid)).toEqual([]);
    expect(checkTagTableImport(valid + "    InitialValue: [\n"))
      .toEqual([expect.objectContaining({ code: "invalid_tag_table_source" })]);
    expect(checkTagTableImport(header + "SimpleTags: {}\n")).toEqual([]);
  });

  it("distinguishes TIA names from names that must also form Windows paths", () => {
    for (const name of ["Panel|One", "Panel.One", "Panel,One", "Panel;One", "Panel'One", "Panel$One",
      "Panel#One", "Panel~One", "Panel?One", "Panel\rOne", "", "    "]) {
      expect(validateTiaName(name)).toBeDefined();
    }
    expect(validateTiaName("Zażółć ąć_漢字")).toBeUndefined();
    expect(validateTiaName("COM¹")).toBeUndefined();
    for (const name of ["NUL", "con", "Com¹", "lPt³", "Last ", "Last.", "NUL.screen.hmi.yml"]) {
      expect(validateVciFileStem(name)).toBeDefined();
    }
    expect(validateVciFileStem("Zażółć ąć_漢字")).toBeUndefined();
  });

  it("checks source in a native V8 host without TextEncoder and enforces the UTF-8 byte limit", () => {
    vi.stubGlobal("TextEncoder", undefined);
    try {
      expect(checkScreenImport({ source: screen("          Lampą: { ObjectType: HmiRectangle }\n") })).toEqual([]);
      const codePointsAtLimit = 32 * 1024 * 1024 / 4;
      const atLimit = "𐍈".repeat(codePointsAtLimit);
      expect(checkScreenImport({ source: atLimit })[0]?.message).toContain("header");
      expect(checkScreenImport({ source: atLimit + "a" })[0]?.message).toContain("32 MiB file limit");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
