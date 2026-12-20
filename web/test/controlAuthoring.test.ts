import { describe, expect, it } from "vitest";
import { isScalar, isSeq } from "yaml";
import { editScreenJson } from "../src/editor/cliBridge";
import { canUseProjectBindingTag } from "../src/editor/projectBindingInventory";
import { projectVciScreen } from "../src/editor/projection";
import { editScreen, type ScreenEditOperation, type ScreenSourceFiles } from "../src/editor/screenEdits";
import { sourceDocument } from "../src/editor/sourcePatches";

const sourcePath = "Screens/Demo.screen.hmi.yml";
const source = [
  "#Version: 2.0", "#DirectExport", "", "Screens:", "  Demo:", "    ObjectType: HmiScreen",
  "    Width: 1920", "    Height: 1080", "    Layers:", "      Layer_0:", "        ObjectType: HmiLayerPart", "",
].join("\n");

// Reduced default structure transcribed from the S1 ControlSamples actual PC Runtime export.
const controls = [
  ["Switch", "HmiToggleSwitch", 32, 32, 80, 40],
  ["Bar", "HmiBar", 252, 32, 80, 320],
  ["Slider", "HmiSlider", 472, 32, 120, 320],
  ["Checkbox", "HmiCheckBoxGroup", 32, 242, 160, 150],
  ["Clock", "HmiClock", 252, 242, 320, 320],
] as const;

const operations: readonly ScreenEditOperation[] = controls.map(([name, type, Left, Top]) => ({
  op: "addItem", name, type, set: { Left, Top },
}));

const projectLanguages = ["en-US", "pl-PL"];

function edit(files: ScreenSourceFiles, edits: readonly ScreenEditOperation[]) {
  return editScreen({ ...files, projectLanguages, batch: { screen: "Demo", operations: edits } });
}

function view(text: string) {
  return projectVciScreen({ sourcePath, source: text }).root.children[0]?.children ?? [];
}

function localizedText(source: string | undefined, key: string): unknown[] {
  const entry = sourceDocument(source ?? "").getIn(["TextLibraries", "TextLibrary", "Entries", key, "Text"], true);
  return isSeq(entry) ? entry.items.map((node) => isScalar(node) ? node.value : undefined) : [];
}

describe("measured PC Runtime control authoring", () => {
  it("creates the five S1 control shapes and their demonstrated parts through the CLI bridge", () => {
    const result = JSON.parse(editScreenJson(JSON.stringify({
      source, projectLanguages, batch: { screen: "Demo", operations },
    }))) as ScreenSourceFiles & { diagnostics: unknown[]; localizedLanguages: string[] };
    expect(result.diagnostics).toEqual([]);
    const items = view(result.source);
    expect(items.map(({ name, objectType, properties: { Left, Top, Width, Height } }) =>
      [name, objectType, Left, Top, Width, Height])).toEqual(controls);
    const thresholds = {
      Maximum_1: { ObjectType: "HmiThresholdPart", Color: "0xFFD01200", Enable: false, ThresholdMode: "Maximum" },
      Upper_1: { ObjectType: "HmiThresholdPart", Color: "0xFFFFBC00", Enable: false, ThresholdMode: "Upper" },
      Normal_1: { ObjectType: "HmiThresholdPart", Color: "0xFF249196", Enable: false, ThresholdMode: "Normal" },
      Lower_1: { ObjectType: "HmiThresholdPart", Color: "0xFF00A3F7", Enable: false, ThresholdMode: "Lower" },
      Minimum_1: { ObjectType: "HmiThresholdPart", Color: "0xFF264D70", Enable: false, ThresholdMode: "Minimum" },
    };
    expect(items[1]?.properties.Thresholds).toEqual(thresholds);
    expect(items[2]?.properties.Thresholds).toEqual(thresholds);
    expect(items[3]?.properties.SelectionItems).toEqual({
      SelectionItems_0: { ObjectType: "HmiSelectionItemPart", Text: "TextLibrary.Text_1" },
      SelectionItems_1: { ObjectType: "HmiSelectionItemPart", Text: "TextLibrary.Text_2" },
      SelectionItems_2: { ObjectType: "HmiSelectionItemPart", Text: "TextLibrary.Text_3" },
    });
    expect(result.localizedLanguages).toEqual(projectLanguages);
    expect(localizedText(result.textLibrary, "Text_1")).toEqual(["Text 1", "Tekst 1"]);
  });

  it("edits captured-style choices and static values without inventing a checkbox ProcessValue", () => {
    const created = edit({ source }, operations);
    const edited = edit(created, [
      { op: "setTypedProperty", item: "Slider", path: ["ProcessValue"], value: 38.5 },
      { op: "setTypedProperty", item: "Checkbox", path: ["SelectionItems", "SelectionItems_0", "IsSelected"], value: true },
      { op: "setItemTexts", item: "Checkbox", selectionItem: "SelectionItems_0", values: { "en-US": "Ready", "pl-PL": "Gotowy" } },
      { op: "setTypedProperty", item: "Clock", path: ["DialMode"], value: "Labels" },
    ]);
    expect(edited.diagnostics).toEqual([]);
    const items = view(edited.source);
    expect(items[2]?.properties.ProcessValue).toBe("38.5");
    const checkbox = items[3]?.properties;
    expect(checkbox).not.toHaveProperty("ProcessValue");
    expect(checkbox?.SelectionItems).toMatchObject({
      SelectionItems_0: { Text: "TextLibrary.Text_4", IsSelected: true },
      SelectionItems_1: { Text: "TextLibrary.Text_2" },
    });
    expect(localizedText(edited.textLibrary, "Text_4")).toEqual(["Ready", "Gotowy"]);
    expect(items[4]?.properties.DialMode).toBe("Labels");
    expect(edit(edited, [
      { op: "setTypedProperty", item: "Checkbox", path: ["ProcessValue"], value: 1 },
    ])).toMatchObject({ source: edited.source, diagnostics: [{ code: "unsupported_typed_property" }] });
  });

  it("uses the measured bidirectional toggle tag binding and rejects an unmeasured slider binding", () => {
    const tag = { name: "DeviceReady", dataType: "Bool", structured: false };
    expect(canUseProjectBindingTag(tag, "tag", "IsAlternateState")).toBe(true);
    expect(canUseProjectBindingTag({ ...tag, dataType: "DInt" }, "tag", "IsAlternateState")).toBe(false);
    const created = edit({ source }, operations);
    const edited = edit(created, [
      { op: "setItemBinding", item: "Switch", property: "IsAlternateState", binding: { kind: "tag", tag: "DeviceReady" } },
    ]);
    expect(edited.diagnostics).toEqual([]);
    expect(view(edited.source)[0]?.properties.Dynamics).toMatchObject({
      IsAlternateState: {
        ObjectType: "HmiTagDynamic", Tag: "DeviceReady", Indirect: false,
        Direction: "biDirectional", Property: "IsAlternateState",
      },
    });
    expect(edit(edited, [
      { op: "setItemBinding", item: "Slider", property: "ProcessValue", binding: { kind: "tag", tag: "UnknownEncoding" } },
    ])).toMatchObject({ source: edited.source, diagnostics: [{ code: "unsupported_binding" }] });
  });
});
