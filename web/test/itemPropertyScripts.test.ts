import { describe, expect, it } from "vitest";
import { editScreenJson } from "../src/editor/cliBridge";
import type { SetPropertyScriptOperation } from "../src/editor/itemPropertyScripts";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenSourceFiles } from "../src/editor/screenEdits";

function source(fields: string, modules = ""): string {
  return [
    "#Version: 2.0", "Screens:", "  Demo:", "    ObjectType: HmiScreen",
    ...(modules ? modules.split("\n") : []),
    "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:", "          Target:",
    "            ObjectType: HmiRectangle", "            BackColor: Gray",
    ...fields.split("\n").map((line) => "            " + line), "",
  ].join("\n");
}

const declared = [
  "    ScriptModules:", "      VirtualTriggerModule:", "        ObjectType: HmiScriptModule",
  "        ScriptFile: Captured.screen.VirtualTriggerModule.hmi.js",
].join("\n");

const script = "return HMIRuntime.Math.RGB(17, 34, 51);";

function operation(body: string = script, property = "BackColor"): SetPropertyScriptOperation {
  return { op: "setPropertyScript", item: "Target", layer: "Layer_0", property, script: body };
}

function edit(files: ScreenSourceFiles, change = operation()) {
  return editScreen({ ...files, sourceStem: "Captured", batch: { screen: "Demo", operations: [change] } });
}

describe("VCI property scripts", () => {
  it("checks a newly staged trigger before deleting another item and rolls back the batch", () => {
    const original = source("Height: 40") + "          A:\n            ObjectType: HmiRectangle\n";
    const result = editScreen({ source: original, sourceStem: "Captured", batch: {
      screen: "Demo", operations: [
        operation('return Screen.Items("A").BackColor;'),
        { op: "deleteItem", item: "A" },
      ],
    } });
    expect(result.diagnostics[0]?.code).toBe("item_reference_found");
    expect(result.source).toBe(original);
    expect(result.triggerModule).toBeUndefined();
  });

  it("keeps intentional blank lines and leaves the binding untouched when the script is unchanged", () => {
    const body = "\r\n/** Prędkość 🟢 */\r\nreturn 42;\r\n\r\n";
    const first = edit({ source: source("Height: 40").replaceAll("\n", "\r\n") }, operation(body));
    expect(first.diagnostics).toEqual([]);
    expect(first.triggerModule).toContain(`{\r\n${body}\r\n}\r\n`);
    expect(edit(first, operation(body))).toEqual(first);
    const second = edit(first, operation(body.replace("42", "12")));
    expect(second.triggerModule).toContain(`{\r\n${body.replace("42", "12")}\r\n}\r\n`);
    expect(edit(second, operation(body.replace("42", "12")))).toEqual(second);
  });

  it("writes the captured trigger package and preserves the event companion through the CLI bridge", () => {
    const yaml = source([
      "Width: 100", "Height: 40", "Dynamics:", "  Visible:", "    ObjectType: HmiTagDynamic",
      "    Tag: CapturedBit # unchanged", "    Property: Visible", "Future: preserved",
    ].join("\n")).replaceAll("\n", "\r\n");
    const eventModule = "// retain this event companion exactly";
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source: yaml, eventModule, sourceStem: "Captured", batch: { screen: "Demo", operations: [operation()] },
    }))) as ScreenSourceFiles & { diagnostics: unknown[] };
    expect(result.diagnostics).toEqual([]);
    expect(result.eventModule).toBe(eventModule);
    expect(result.triggerModule).toContain(`export function Deifinu_BackColor_Trigger_1(item, triggerDataSet) {\r\n${script}\r\n}\r\n`);
    const { root } = projectVciScreen({ sourcePath: "Screens/Captured.screen.hmi.yml", source: result.source });
    expect(root.properties.ScriptModules).toEqual({
      VirtualTriggerModule: { ObjectType: "HmiScriptModule", ScriptFile: "Captured.screen.VirtualTriggerModule.hmi.js" },
    });
    expect(root.children[0]?.children[0]?.properties).toMatchObject({
      BackColor: "Gray", Future: "preserved", Dynamics: {
        Visible: { ObjectType: "HmiTagDynamic", Tag: "CapturedBit", Property: "Visible" },
        BackColor: { ObjectType: "HmiScriptDynamic", Script: "VirtualTriggerModule.Deifinu_BackColor_Trigger_1",
          TagTriggerMode: "Automatic", Property: "BackColor" },
      },
    });
    expect(result.source).toContain("Tag: CapturedBit # unchanged");
  });

  it("rebinds only the selected automatic script and leaves existing exports byte-for-byte", () => {
    const yaml = source([
      "Width: 80", "Height: 25", "Dynamics:", "  BackColor:", "    ObjectType: HmiScriptDynamic",
      "    Script: VirtualTriggerModule.Deifinu_BackColor_Trigger_1 # selected", "    TagTriggerMode: Automatic",
      "    Property: BackColor", "    Future: preserve", "  Visible:", "    ObjectType: HmiScriptDynamic",
      "    Script: VirtualTriggerModule.CheckVisible", "    TagTriggerMode: Automatic", "    Property: Visible",
    ].join("\n"), declared);
    const triggerModule = [
      "// Keep header", "export function Deifinu_BackColor_Trigger_1(item, triggerDataSet) { return 7; }",
      "export function CheckVisible(item, triggerDataSet) { return true; }", "",
    ].join("\n");
    const result = edit({ source: yaml, triggerModule });
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(yaml.replace("Deifinu_BackColor_Trigger_1 # selected", "Deifinu_BackColor_Trigger_2 # selected"));
    expect(result.triggerModule).toBe(triggerModule + `export function Deifinu_BackColor_Trigger_2(item, triggerDataSet) {\n${script}\n}\n`);
  });

  it("keeps checking a retained export after rebinding until its last reference is removed", () => {
    const original = source("Height: 40") + "          A:\n            ObjectType: HmiRectangle\n";
    const lookup = 'return Screen.Items("A").BackColor;';
    const first = edit({ source: original }, operation(lookup));
    const rebound = edit(first, operation("return 42;"));
    expect(rebound.diagnostics).toEqual([]);
    expect(rebound.source).toContain("VirtualTriggerModule.Deifinu_BackColor_Trigger_2");
    expect(rebound.triggerModule).toContain(first.triggerModule!);
    const remove = (triggerModule: string) => editScreen({
      source: rebound.source, triggerModule, sourceStem: "Captured",
      batch: { screen: "Demo", operations: [{ op: "deleteItem", item: "A" }] },
    });
    const blocked = remove(rebound.triggerModule!);
    expect(blocked.diagnostics[0]?.message).toContain("VirtualTriggerModule.Deifinu_BackColor_Trigger_1");
    expect(blocked.source).toBe(rebound.source);
    const cleared = rebound.triggerModule!.replace(lookup, "return 21;");
    const allowed = remove(cleared);
    expect(allowed.diagnostics).toEqual([]);
    expect(allowed.source).not.toContain("          A:");
    expect(allowed.triggerModule).toBe(cleared);
  });

  it("rejects malformed or multi-export bodies and keeps the original module", () => {
    const files = { source: source("Height: 40", declared), triggerModule: "// native trigger header\n" };
    for (const body of ["return (;", "return 7; }\nexport function Extra() {"]) {
      expect(edit(files, operation(body))).toMatchObject({
        ...files, diagnostics: [{ code: "invalid_property_script" }],
      });
    }
  });

  it("protects conflicting dynamics, missing sidecars, and unsupported properties", () => {
    const existing = source([
      "Dynamics:", "  BackColor:", "    ObjectType: HmiTagDynamic", "    Tag: ColorValue",
      "    Property: BackColor",
    ].join("\n"));
    const missing = source("Height: 40", declared);
    expect(edit({ source: existing })).toMatchObject({
      source: existing, diagnostics: [{ code: "unsupported_property_dynamization" }],
    });
    expect(edit({ source: missing })).toMatchObject({
      source: missing, diagnostics: [{ code: "missing_trigger_module" }],
    });
    expect(edit({ source: existing }, operation(script, "Width"))).toMatchObject({
      source: existing, diagnostics: [{ code: "unsupported_property_script" }],
    });
  });
});
