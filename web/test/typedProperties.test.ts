import { describe, expect, it } from "vitest";
import { editScreenJson } from "../src/editor/cliBridge";
import { editScreen, type ScreenEditOperation } from "../src/editor/screenEdits";
import { isTypedPropertyDynamic } from "../src/editor/typedProperties";

function screen(fields: string, type = "HmiButton"): string {
  return [
    "#Version: 2.0", "Screens:", "  Demo:", "    ObjectType: HmiScreen", "    Layers:",
    "      Layer_0:", "        ObjectType: HmiLayerPart", "        Items:", "          Target:",
    `            ObjectType: ${type}`, ...fields.split("\n").map((line) => "            " + line), "",
  ].join("\n");
}

function operation(path: readonly string[], value: string | number | boolean): ScreenEditOperation {
  return { op: "setTypedProperty", item: "Target", layer: "Layer_0", path, value };
}

function edit(source: string, operations: readonly ScreenEditOperation[]) {
  return editScreen({ source, batch: { screen: "Demo", operations } });
}

describe("typed VCI properties", () => {
  it("writes known nested and direct scalars with exact surrounding source retention", () => {
    const source = screen([
      "BackColor: White", "Visible: False", "Content:", "  ObjectType: HmiContentPart",
      "  Spacing: '5' # keep", "  ContentMode: GraphicAndText", "  Future: value", "Unknown: retained",
    ].join("\n")).replaceAll("\n", "\r\n");
    const result = edit(source, [
      operation(["BackColor"], "#1122AA44"), operation(["Visible"], true),
      operation(["Content", "Spacing"], 8), operation(["Content", "ContentMode"], "Text"),
    ]);
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(source.replace("BackColor: White", 'BackColor: "0x441122AA"')
      .replace("Visible: False", "Visible: True").replace("Spacing: '5'", "Spacing: '8'")
      .replace("ContentMode: GraphicAndText", "ContentMode: Text"));
  });

  it("materializes an omitted, known Content part under a flow-form object", () => {
    const source = '#Version: 2.0\n{ Screens: { Demo: { ObjectType: HmiScreen, Layers: { Layer_0: { ObjectType: HmiLayerPart, Items: { Target: { ObjectType: HmiButton, Other: retained } } } } } } }\n';
    const result = edit(source, [operation(["Content", "SplitRatio"], 0.6)]);
    expect(result.diagnostics).toEqual([]);
    expect(result.source).toBe(source.replace("Other: retained }", 'Other: retained, "Content": {"ObjectType":"HmiContentPart","SplitRatio":0.6}}'));
  });

  it("accepts a known graphic reference through the CLI bridge and rejects a different namespace", () => {
    const source = screen("Graphic: GraphicCollection.Old\nUnknown: retained", "HmiGraphicView");
    const result: unknown = JSON.parse(editScreenJson(JSON.stringify({
      source, batch: { screen: "Demo", operations: [operation(["Graphic"], "GraphicCollection.Pump")] },
    })));
    expect(result).toMatchObject({
      source: source.replace("GraphicCollection.Old", "GraphicCollection.Pump"), diagnostics: [],
    });
    expect(edit(source, [operation(["Graphic"], "@Default.Pump")])).toMatchObject({
      source, diagnostics: [{ code: "invalid_typed_property", property: "Graphic" }],
    });
  });

  it("rolls back a batch that includes unknown fields, wrong types or an unsupported choice", () => {
    const source = screen("Visible: True\nContent:\n  ObjectType: HmiContentPart\n  Spacing: 5");
    for (const [invalid, code] of [
      [operation(["Visible"], "False"), "invalid_typed_property"],
      [operation(["Content", "TextPosition"], "Sideways"), "invalid_typed_property"],
      [operation(["Content", "Spacing"], 2.5), "invalid_typed_property"],
      [operation(["Content", "Future"], 1), "unsupported_typed_property"],
      [operation(["Text"], "Inline"), "unsupported_typed_property"],
    ] as const) {
      expect(edit(source, [operation(["Visible"], false), invalid])).toMatchObject({
        source, diagnostics: [{ code }],
      });
    }
  });

  it("rejects malformed or dynamized nested structures", () => {
    const wrongType = screen("Content:\n  ObjectType: HmiOtherPart\n  Spacing: 5");
    expect(edit(wrongType, [operation(["Content", "Spacing"], 7)])).toMatchObject({
      source: wrongType, diagnostics: [{ code: "invalid_property_structure" }],
    });
    const dynamic = screen([
      "Content:", "  ObjectType: HmiContentPart", "  Spacing: 5", "  Dynamics:",
      "    Track:", "      Property: Spacing", "      ObjectType: HmiTagDynamic", "      Tag: Existing",
    ].join("\n"));
    expect(edit(dynamic, [operation(["Content", "Spacing"], 7)])).toMatchObject({
      source: dynamic, diagnostics: [{ code: "dynamic_property" }],
    });
    expect(isTypedPropertyDynamic({ Content: { Dynamics: { Track: { Property: "Spacing" } } } }, ["Content", "Spacing"]))
      .toBe(true);
  });
});
